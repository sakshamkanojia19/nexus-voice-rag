"""Which models a key can actually use, asked of the provider itself.

Model ids used to live only in config, and every vendor retires them on its
own schedule: OpenAI shut `gpt-4.1-nano` down on 2026-10-23 and the whole
GPT-5 family on 2026-12-11, and from then on every turn that asked for one
failed with a 404 until someone edited the server's settings. So the picker's
options, and the fallback for any role whose configured model has gone, come
from the provider's own `GET /models` for the key that will pay for the turn.
xAI and Groq serve the same endpoint, so one code path covers all three.

Config still matters. A configured model that the key can use is always kept;
the live list only fills in for one that has disappeared. When the listing
itself fails (network, an upstream outage), everything falls back to config,
which is exactly the behaviour before this module existed.

**Keys are not kept.** The cache is keyed by a SHA-256 digest of the key,
the same way vectorstore.py keys its per-key clients, and it holds nothing
but model ids. The key goes only to its own provider's `/models`, the same
host the turn itself is about to be sent to.
"""
from __future__ import annotations

import hashlib
import logging
import re
import time
from collections import OrderedDict
from dataclasses import dataclass, replace
from typing import Literal

import httpx

from . import config, providers
from .providers import OPENAI, Models, Provider

log = logging.getLogger("universalcb.model_catalog")

Tier = Literal["fast", "balanced", "capable"]

#: OpenAI models that are still served but have a published shutdown date, so
#: the picker can say so instead of letting someone build on one. From
#: https://developers.openai.com/api/docs/deprecations, checked 2026-12-20.
#: Stale entries are harmless: a model past its date is no longer listed.
RETIRING: dict[str, str] = {
    "gpt-4o": "2027-01-14",
    "gpt-4o-mini": "2027-01-14",
    "gpt-4.1": "2027-01-14",
    "gpt-4.1-mini": "2027-01-14",
    "gpt-5.1": "2027-04-01",
    "gpt-5.4-nano": "2027-04-01",
}

#: OpenAI models that reject function calling on Chat Completions, which is
#: the API the agent loop uses. Offered, they would answer without document
#: or web search and fail outright once a tool is bound, so they are not.
NO_TOOLS_ON_CHAT_COMPLETIONS = frozenset({"gpt-6-astra", "gpt-6.1-sol"})

# Families on a models listing that are not chat models: speech, images,
# embeddings, moderation, and endpoints that need the Responses API or a
# dedicated tool (pro, codex, deep research, computer use).
_NOT_CHAT = re.compile(
    r"embed|tts|transcribe|whisper|audio|realtime|speech|image|imagine|dall-e|sora|"
    r"moderation|search|codex|deep-research|computer-use|live|cyber|chat-latest|"
    r"instruct|babbage|davinci|guard|orpheus|playai|(^|-)pro($|-)",
    re.IGNORECASE,
)
#: OpenAI lists dated snapshots next to each alias (gpt-4o-2024-08-06). The
#: alias is the one to offer; the snapshots would only multiply the menu.
_OPENAI_SNAPSHOT = re.compile(r"-\d{4}-\d{2}-\d{2}$|-\d{4}$")
#: Generations too old to be worth offering even while still listed.
_OPENAI_LEGACY = re.compile(r"^gpt-3|^gpt-4($|-)", re.IGNORECASE)

# Parameter counts are anchored so that 20b doesn't also match 120b.
_FAST = re.compile(r"nano|luna|non-reasoning|-fast|instant|lite|(?<![\d.])(?:8|20)b\b", re.IGNORECASE)
_BALANCED = re.compile(r"mini|terra|small|flash", re.IGNORECASE)

#: Which tier each role reaches for first when its configured model is gone.
_ROLE_TIERS: dict[str, tuple[Tier, ...]] = {
    "instant": ("fast", "balanced", "capable"),
    "quick_voice": ("fast", "balanced", "capable"),
    "voice": ("balanced", "fast", "capable"),
    "default": ("balanced", "capable", "fast"),
    "deep": ("capable", "balanced", "fast"),
    "thinking": ("capable", "balanced", "fast"),
}

_TTL_S = 600.0
#: A failed listing is retried sooner than a good one is refreshed, but not on
#: every turn: an upstream outage shouldn't add a timeout to each request.
_FAILED_TTL_S = 60.0
_CACHE_MAX = 1024
_TIMEOUT_S = 5.0


@dataclass(frozen=True)
class ModelInfo:
    id: str
    tier: Tier
    reasoning: bool
    #: ISO date the provider will shut it down, if one is published.
    retires: str | None
    #: Unix time the provider says the model was created; orders "newest".
    created: int = 0

    def as_dict(self) -> dict:
        return {"id": self.id, "tier": self.tier, "reasoning": self.reasoning, "retires": self.retires}


def tier_of(model_id: str) -> Tier:
    if _FAST.search(model_id):
        return "fast"
    if _BALANCED.search(model_id):
        return "balanced"
    return "capable"


def is_chat_model(provider: Provider, model_id: str) -> bool:
    if ":" in model_id or _NOT_CHAT.search(model_id):
        return False
    if provider is OPENAI:
        m = model_id.lower()
        if not (m.startswith("gpt-") or re.match(r"o\d", m)):
            return False
        if _OPENAI_SNAPSHOT.search(m) or _OPENAI_LEGACY.search(m):
            return False
        if m in NO_TOOLS_ON_CHAT_COMPLETIONS:
            return False
    return True


def describe(provider: Provider, model_id: str, created: int = 0) -> ModelInfo:
    return ModelInfo(
        id=model_id,
        tier=tier_of(model_id),
        reasoning=providers.is_reasoning_model(provider, model_id),
        retires=RETIRING.get(model_id) if provider is OPENAI else None,
        created=created,
    )


def _order(infos: list[ModelInfo]) -> list[ModelInfo]:
    """Newest first, retiring last; ties broken by id so the menu is stable."""
    return sorted(infos, key=lambda i: (i.retires is not None, -i.created, i.id))


# ── Live listing ────────────────────────────────────────────────────────────
# No lock: two first requests for the same key may both list, which costs one
# spare free GET. A shared lock would make every caller wait on the slowest
# provider.
_cache: OrderedDict[str, tuple[float, list[ModelInfo] | None]] = OrderedDict()


def _digest(provider: Provider, api_key: str) -> str:
    return hashlib.sha256(f"{provider.id}:{api_key}".encode()).hexdigest()


async def _fetch(provider: Provider, api_key: str) -> list[ModelInfo] | None:
    base = (provider.base_url or "https://api.openai.com/v1").rstrip("/")
    try:
        async with httpx.AsyncClient(timeout=_TIMEOUT_S) as client:
            r = await client.get(f"{base}/models", headers={"Authorization": f"Bearer {api_key}"})
    except httpx.HTTPError as e:
        log.warning("model listing failed for %s: %s", provider.id, type(e).__name__)
        return None
    if r.status_code != 200:
        # The body is the provider's, and some quote the key they rejected, so
        # only the status is logged.
        log.warning("model listing for %s returned HTTP %s", provider.id, r.status_code)
        return None
    try:
        data = r.json().get("data") or []
    except ValueError:
        return None
    infos = [
        describe(provider, str(m.get("id")), int(m.get("created") or 0))
        for m in data
        if isinstance(m, dict) and m.get("id") and is_chat_model(provider, str(m["id"]))
    ]
    return _order(infos) or None


async def live_models(provider: Provider, api_key: str | None) -> list[ModelInfo] | None:
    """The chat models `api_key` can call on `provider`, newest first, or None
    when that isn't known (no key, listing off, or the provider didn't answer)."""
    if not api_key or not config.LIVE_MODEL_LIST:
        return None
    digest = _digest(provider, api_key)
    now = time.monotonic()
    hit = _cache.get(digest)
    if hit and hit[0] > now:
        _cache.move_to_end(digest)
        return hit[1]
    found = await _fetch(provider, api_key)
    _cache[digest] = (time.monotonic() + (_TTL_S if found else _FAILED_TTL_S), found)
    _cache.move_to_end(digest)
    while len(_cache) > _CACHE_MAX:
        _cache.popitem(last=False)
    return found


def reset() -> None:
    """Forget every listing. For tests."""
    _cache.clear()


# ── Roles ───────────────────────────────────────────────────────────────────
def _is_variant(m: ModelInfo, others: list[ModelInfo]) -> bool:
    """A specialised edition of another listed model of the same tier:
    `gpt-6-luna-healthcare` next to `gpt-6-luna`. Fine to pick by hand, wrong
    to answer general questions with unasked. The same-tier condition keeps
    `gpt-5.4-mini` (a different size of `gpt-5.4`, not an edition) eligible."""
    return any(o.id != m.id and o.tier == m.tier and m.id.startswith(o.id + "-") for o in others)


def _substitute(provider: Provider, role: str, live: list[ModelInfo]) -> str | None:
    current = [m for m in live if m.retires is None] or live
    if role == "thinking":
        current = [m for m in current if m.reasoning] or current
    # Newest alone isn't enough: a specialised variant is often the newest
    # entry in its tier, and was once picked for every Instant turn.
    general = [m for m in current if not _is_variant(m, current)] or current
    for tier in _ROLE_TIERS[role]:
        for m in general:  # already newest first
            if m.tier == tier:
                return m.id
    return general[0].id if general else None


def resolve(provider: Provider, live: list[ModelInfo] | None) -> Models:
    """The configured models, with any the key can no longer use replaced.

    Without a live list nothing changes: config is the only information.
    """
    configured = providers.models(provider)
    if not live:
        return configured
    available = {m.id for m in live}
    picks: dict[str, str] = {}
    for role in _ROLE_TIERS:
        want = getattr(configured, role)
        if want in available:
            picks[role] = want
            continue
        sub = _substitute(provider, role, live)
        if sub:
            log.info("%s %s model %r unavailable on this key; using %r", provider.id, role, want, sub)
            picks[role] = sub
    return replace(configured, **picks, chat=[m.id for m in live])


async def for_key(provider: Provider, api_key: str | None) -> tuple[Models, list[ModelInfo] | None]:
    live = await live_models(provider, api_key)
    return resolve(provider, live), live
