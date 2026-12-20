"""How often a caller may spend.

The rest of the backend already copes with *being* rate-limited: a provider's
429 is relayed to the user with its Retry-After, and a search tier that starts
refusing is paused while the others answer. This module is the other
direction — limiting our own callers, so one script can't hammer the routes
that cost money (a model call, an embedding, a Whisper decode) or turn the
server into an open relay for its upstreams.

**Keyed on what the caller cannot change.** A signed-in caller is limited per
account: their id comes from a verified token, so there is no way to mint a
fresh one per request. An anonymous caller is limited per client IP instead —
the anonymous cookie costs nothing to discard, and a budget keyed on it would
reset every time someone cleared their cookies.

Each route group gets a token bucket: `N` requests a minute, refilled
continuously, so a quiet caller can still burst up to a full minute's worth at
once. Over the limit is a 429 carrying `Retry-After`, the same contract the
app already honours from its providers.

Buckets live in this process's memory. That is the right trade for a single
instance and keeps the limiter free of infrastructure; scaled out, each
instance enforces its own share.
"""
from __future__ import annotations

import math
import threading
import time
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass

from fastapi import Depends, HTTPException, Request
from starlette.requests import HTTPConnection

from . import config
from .auth import Principal, require_principal


@dataclass(frozen=True)
class Limit:
    name: str
    per_minute: int
    #: Shown to the user, so it says what was limited rather than which route.
    what: str


CHAT = Limit("chat", config.RATE_LIMIT_CHAT_PER_MIN, "messages")
UPLOAD = Limit("upload", config.RATE_LIMIT_UPLOAD_PER_MIN, "file uploads")
TRANSCRIBE = Limit("transcribe", config.RATE_LIMIT_TRANSCRIBE_PER_MIN, "voice transcriptions")
SUGGEST = Limit("suggest", config.RATE_LIMIT_SUGGEST_PER_MIN, "search suggestions")
SYNC = Limit("sync", config.RATE_LIMIT_SYNC_PER_MIN, "conversation saves")
MODELS = Limit("models", config.RATE_LIMIT_MODELS_PER_MIN, "model list refreshes")


class Buckets:
    """Token buckets for one route group, keyed by caller.

    Bounded: past `max_keys` the least recently seen caller is dropped. That is
    the lenient direction — an evicted caller comes back with a full bucket —
    and the least recently seen one is almost always full by then anyway.
    """

    def __init__(
        self, per_minute: int, max_keys: int = 10_000,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.capacity = float(per_minute)
        self.rate = per_minute / 60.0  # tokens per second
        self.max_keys = max_keys
        self._clock = clock
        self._state: OrderedDict[str, tuple[float, float]] = OrderedDict()  # key -> (tokens, at)
        # Routes run in the event loop but /ws turns and threadpool deps can
        # interleave; the critical section is a few float ops, so a plain lock.
        self._lock = threading.Lock()

    def take(self, key: str, cost: int = 1) -> int | None:
        """Spend `cost` tokens. None if allowed, else seconds until it would be.

        A refused request spends nothing, so retrying after the wait succeeds.
        """
        now = self._clock()
        with self._lock:
            tokens, at = self._state.get(key, (self.capacity, now))
            tokens = min(self.capacity, tokens + (now - at) * self.rate)
            if tokens >= cost:
                self._state[key] = (tokens - cost, now)
                self._state.move_to_end(key)
                if len(self._state) > self.max_keys:
                    self._state.popitem(last=False)
                return None
            self._state[key] = (tokens, now)
            self._state.move_to_end(key)
            # A cost larger than the whole bucket can never be paid in one go;
            # report a full refill rather than a wait that would never end.
            missing = min(cost, self.capacity) - tokens
            return max(1, math.ceil(missing / self.rate))


_buckets: dict[str, Buckets] = {}


def _bucket(limit: Limit) -> Buckets:
    found = _buckets.get(limit.name)
    if found is None or found.capacity != limit.per_minute:
        found = _buckets[limit.name] = Buckets(limit.per_minute)
    return found


def reset() -> None:
    """Forget every caller. For tests."""
    _buckets.clear()


def client_ip(conn: HTTPConnection) -> str:
    """The caller's IP, honouring only as many proxies as we were told exist.

    Behind a load balancer the TCP peer is the proxy, and every anonymous user
    would share one budget. `X-Forwarded-For` fixes that but is client-writable:
    each proxy *appends* the address it saw, so only the last
    `TRUSTED_PROXY_HOPS` entries were written by infrastructure we trust. The
    one just inside them is the real client; anything further left could be
    whatever the caller typed.
    """
    hops = config.TRUSTED_PROXY_HOPS
    if hops > 0:
        chain = [p.strip() for p in conn.headers.get("x-forwarded-for", "").split(",") if p.strip()]
        if len(chain) >= hops:
            return chain[-hops]
    return conn.client.host if conn.client else "unknown"


def caller_key(principal: Principal, conn: HTTPConnection) -> str:
    if principal.is_authenticated:
        return principal.owner_key
    return f"ip:{client_ip(conn)}"


def check(limit: Limit, principal: Principal, conn: HTTPConnection, cost: int = 1) -> int | None:
    """Seconds to wait if this caller is over `limit`, else None (and spent)."""
    if not config.RATE_LIMIT_ENABLED or limit.per_minute <= 0:
        return None
    return _bucket(limit).take(caller_key(principal, conn), cost)


def message(limit: Limit, wait: int) -> str:
    return (
        f"You've hit this server's limit of {limit.per_minute} {limit.what} a minute. "
        f"Try again in about {wait} seconds."
    )


def enforce(limit: Limit, principal: Principal, conn: HTTPConnection, cost: int = 1) -> None:
    """Raise 429 with Retry-After when the caller is over `limit`."""
    wait = check(limit, principal, conn, cost)
    if wait is not None:
        raise HTTPException(
            status_code=429, detail=message(limit, wait),
            headers={"Retry-After": str(wait)},
        )


def limited(
    limit: Limit, resolve: Callable[..., Principal] = require_principal,
) -> Callable[..., Principal]:
    """Route dependency: the caller's principal, spent against `limit`.

    Stands in for `resolve` (by default `require_principal`), which it runs
    first — so an anonymous caller on a sign-in-only deployment gets the 401
    that tells them what to do, not a 429 that tells them to wait.
    """
    def dep(request: Request, principal: Principal = Depends(resolve)) -> Principal:
        enforce(limit, principal, request)
        return principal

    return dep
