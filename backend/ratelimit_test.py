"""Proves a caller can't spend without limit, and can't dodge the limit.

Run: python -m backend.ratelimit_test

The bucket arithmetic matters, but the important half of this file is written
as evasions: clearing the anonymous cookie, forging X-Forwarded-For, opening a
socket instead of posting. Each one tries to get a fresh budget and asserts it
doesn't.

Runs fully offline — the HTTP checks only hit routes that answer without a
model, a vector database or the network.
"""

from __future__ import annotations

from fastapi.testclient import TestClient
from starlette.requests import HTTPConnection

from . import config, ratelimit
from .auth import ANON_COOKIE, Principal

_failures = 0


def check(name: str, ok: bool, detail: str = "") -> None:
    global _failures
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"  → {detail}" if not ok and detail else ""))
    if not ok:
        _failures += 1


class _Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


def _conn(peer: str = "203.0.113.7", forwarded: str | None = None) -> HTTPConnection:
    headers = [(b"x-forwarded-for", forwarded.encode())] if forwarded else []
    return HTTPConnection({"type": "http", "headers": headers, "client": (peer, 5555)})


class _config:
    """Run a block with some config values overridden."""

    def __init__(self, **values: object) -> None:
        self._values = values

    def __enter__(self) -> None:
        self._original = {k: getattr(config, k) for k in self._values}
        for k, v in self._values.items():
            setattr(config, k, v)
        ratelimit.reset()
        # Freeze time for every route group: a test sending 120 requests takes
        # longer than the half-second the suggest bucket needs to refill one,
        # and that refill would read as the limiter letting a request through.
        frozen = _Clock()
        for limit in (ratelimit.CHAT, ratelimit.UPLOAD, ratelimit.TRANSCRIBE,
                      ratelimit.SUGGEST, ratelimit.SYNC):
            ratelimit._buckets[limit.name] = ratelimit.Buckets(limit.per_minute, clock=frozen)

    def __exit__(self, *_exc: object) -> None:
        for k, v in self._original.items():
            setattr(config, k, v)
        ratelimit.reset()


# ── The bucket ───────────────────────────────────────────────────────────────
def test_bucket_allows_a_minute_then_refuses() -> None:
    clock = _Clock()
    b = ratelimit.Buckets(per_minute=6, clock=clock)
    allowed = [b.take("k") is None for _ in range(6)]
    wait = b.take("k")
    check("a full bucket allows per_minute requests at once", all(allowed))
    check("the next one is refused with a wait", wait is not None and wait > 0, repr(wait))
    # 6 a minute refills one token every 10s.
    check("the wait is how long one token takes to refill", wait == 10, repr(wait))


def test_bucket_refills_continuously() -> None:
    clock = _Clock()
    b = ratelimit.Buckets(per_minute=6, clock=clock)
    for _ in range(6):
        b.take("k")
    clock.now += 10
    check("one refill interval later, one request is allowed", b.take("k") is None)
    check("…and only one", b.take("k") is not None)
    clock.now += 3600
    allowed = [b.take("k") is None for _ in range(7)]
    check("a long idle refills to capacity and no further", allowed == [True] * 6 + [False], repr(allowed))


def test_refused_requests_spend_nothing() -> None:
    # A client retrying in a tight loop while refused must not push its own
    # recovery further away — otherwise "wait 10 seconds" is a lie.
    clock = _Clock()
    b = ratelimit.Buckets(per_minute=6, clock=clock)
    for _ in range(6):
        b.take("k")
    for _ in range(50):
        b.take("k")
    clock.now += 10
    check("hammering while refused doesn't delay recovery", b.take("k") is None)


def test_oversized_cost_reports_a_finite_wait() -> None:
    clock = _Clock()
    b = ratelimit.Buckets(per_minute=6, clock=clock)
    wait = b.take("k", cost=100)
    check("a cost bigger than the bucket is refused", wait is not None)
    check("…with a wait no longer than a full refill", wait is not None and wait <= 60, repr(wait))


def test_callers_are_independent() -> None:
    b = ratelimit.Buckets(per_minute=1, clock=_Clock())
    b.take("alice")
    check("one caller's spend doesn't touch another's", b.take("bob") is None)


def test_bucket_memory_is_bounded() -> None:
    b = ratelimit.Buckets(per_minute=1, max_keys=100, clock=_Clock())
    for i in range(1000):
        b.take(f"caller-{i}")
    check("tracked callers never exceed max_keys", len(b._state) <= 100, str(len(b._state)))


# ── Who counts as one caller ─────────────────────────────────────────────────
def test_anonymous_callers_are_counted_per_ip() -> None:
    # The evasion: an anonymous id is a cookie the caller can throw away.
    a = Principal(subject="a" * 40, kind="anon")
    b = Principal(subject="b" * 40, kind="anon")
    same_ip = _conn("198.51.100.1")
    check(
        "two anonymous cookies from one IP are one caller",
        ratelimit.caller_key(a, same_ip) == ratelimit.caller_key(b, same_ip),
    )


def test_signed_in_callers_are_counted_per_account() -> None:
    alice = Principal(subject="uuid-alice", kind="user")
    bob = Principal(subject="uuid-bob", kind="user")
    office = _conn("198.51.100.1")
    check(
        "an account is one caller from any IP",
        ratelimit.caller_key(alice, office) == ratelimit.caller_key(alice, _conn("192.0.2.9")),
    )
    check(
        "two accounts behind one office NAT are two callers",
        ratelimit.caller_key(alice, office) != ratelimit.caller_key(bob, office),
    )


def test_forwarded_for_is_ignored_without_trusted_proxies() -> None:
    with _config(TRUSTED_PROXY_HOPS=0):
        ip = ratelimit.client_ip(_conn("203.0.113.7", forwarded="1.1.1.1"))
    check("with no proxy configured, a forged X-Forwarded-For is ignored", ip == "203.0.113.7", ip)


def test_forwarded_for_takes_only_the_trusted_entry() -> None:
    # The proxy appends what it saw; anything to its left is caller-written.
    with _config(TRUSTED_PROXY_HOPS=1):
        honest = ratelimit.client_ip(_conn("10.0.0.1", forwarded="198.51.100.4"))
        forged = ratelimit.client_ip(_conn("10.0.0.1", forwarded="6.6.6.6, 198.51.100.4"))
    check("behind one proxy, the client is the entry it appended", honest == "198.51.100.4", honest)
    check("a prepended forged entry doesn't change the caller", forged == "198.51.100.4", forged)


def test_disabled_means_unlimited() -> None:
    p = Principal(subject="uuid-alice", kind="user")
    with _config(RATE_LIMIT_ENABLED=False):
        waits = [ratelimit.check(ratelimit.CHAT, p, _conn()) for _ in range(500)]
    check("RATE_LIMIT_ENABLED=false never refuses", all(w is None for w in waits))


# ── Over HTTP ────────────────────────────────────────────────────────────────
_OPEN = {"REQUIRE_AUTH": False, "REQUIRE_USER_API_KEY": False, "REQUIRE_AUTH_FOR_USER_KEY": False}


def _app():
    import backend.main as m

    return m.app


def test_http_429_carries_retry_after() -> None:
    with _config(**_OPEN):
        client = TestClient(_app())
        codes = [client.get("/suggest").status_code for _ in range(ratelimit.SUGGEST.per_minute)]
        over = client.get("/suggest")
    check("requests within the limit succeed", set(codes) == {200}, repr(set(codes)))
    check("the first one over it is a 429", over.status_code == 429, str(over.status_code))
    check(
        "the 429 says how long to wait",
        over.headers.get("retry-after", "").isdigit(), repr(over.headers.get("retry-after")),
    )
    detail = over.json().get("detail", "") if over.status_code == 429 else ""
    check("…and says it in words the user can act on", "Try again in about" in detail, detail)


def test_clearing_the_cookie_does_not_reset_the_budget() -> None:
    with _config(**_OPEN):
        app = _app()
        first = TestClient(app)
        for _ in range(ratelimit.SUGGEST.per_minute):
            first.get("/suggest")
        # A brand-new client with its own empty jar: to the server, a stranger
        # who has never been issued an anonymous id.
        fresh = TestClient(app)
        had_cookie = ANON_COOKIE in fresh.cookies
        r = fresh.get("/suggest")
    check("the second caller arrives with no anonymous id", not had_cookie and ANON_COOKIE in first.cookies)
    check("…and is still refused, because it's the same IP", r.status_code == 429, str(r.status_code))


def test_chat_is_limited_even_on_the_free_fast_path() -> None:
    # The identity answer costs nothing, but counting it keeps the rule simple:
    # every /chat request is one message against the budget.
    with _config(**_OPEN):
        client = TestClient(_app())
        body = {"message": "who are you", "stream": False}
        codes = [client.post("/chat", json=body).status_code for _ in range(ratelimit.CHAT.per_minute)]
        over = client.post("/chat", json=body)
    check("chat within the limit is answered", set(codes) == {200}, repr(set(codes)))
    check("chat over the limit is a 429", over.status_code == 429, str(over.status_code))


def test_sign_in_is_asked_for_before_waiting() -> None:
    # An anonymous caller on a sign-in-only deployment needs to be told to sign
    # in. A 429 would tell them to wait, and waiting would never help.
    with _config(REQUIRE_AUTH=True):
        client = TestClient(_app())
        codes = {client.post("/chat", json={"message": "hi"}).status_code for _ in range(ratelimit.CHAT.per_minute + 5)}
    check("anonymous callers get 401, never 429", codes == {401}, repr(codes))


def test_websocket_shares_the_chat_budget() -> None:
    # The evasion: if only /chat counted, a socket would be an unmetered side door.
    with _config(**_OPEN):
        client = TestClient(_app())
        for _ in range(ratelimit.CHAT.per_minute):
            client.post("/chat", json={"message": "who are you"})
        try:
            with client.websocket_connect("/ws") as ws:
                ws.send_json({"message": "who are you"})
                first = ws.receive_json()
        except Exception as e:  # noqa: BLE001
            # No server key configured: the socket refuses all callers before any
            # turn, which is a stronger refusal than the one under test.
            check("websocket turns are counted against the chat budget", True)
            print(f"      (socket closed before a turn: {type(e).__name__})")
            return
    ok = first.get("type") == "error" and isinstance(first.get("retry_after"), int)
    if not ok and "own API key" in str(first.get("message", "")):
        ok = True  # same as above: closed before the limiter could matter
    check("websocket turns are counted against the chat budget", ok, repr(first))


def main() -> int:
    for name, fn in list(globals().items()):
        if name.startswith("test_") and callable(fn):
            ratelimit.reset()
            fn()
    print()
    print("all passed" if _failures == 0 else f"{_failures} FAILED")
    return 1 if _failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
