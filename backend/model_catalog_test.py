"""A retired model must degrade to a current one, never to a failed turn.

Run: python -m backend.model_catalog_test

The failure this guards against: OpenAI retires a model the config still
names, and every turn in that mode answers with a 404 until someone edits the
server. Here the provider's `/models` is played by an httpx MockTransport, so
the whole file runs offline.
"""
from __future__ import annotations

import asyncio

import httpx
from fastapi.testclient import TestClient

from . import config, model_catalog, providers
from .credentials_test import VALID
from .main import ChatRequest, _agent_profile
from .model_catalog import describe, is_chat_model, resolve
from .providers import GROQ, OPENAI, XAI

GROQ_KEY = "gsk_" + "Z9y8X7w6V5u4T3s2" * 3

_failures = 0


def check(name: str, ok: bool, detail: str = "") -> None:
    global _failures
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"  -> {detail}" if not ok and detail else ""))
    if not ok:
        _failures += 1


class _config:
    def __init__(self, **values: object) -> None:
        self._values = values

    def __enter__(self) -> None:
        self._original = {k: getattr(config, k) for k in self._values}
        for k, v in self._values.items():
            setattr(config, k, v)
        model_catalog.reset()

    def __exit__(self, *_exc: object) -> None:
        for k, v in self._original.items():
            setattr(config, k, v)
        model_catalog.reset()


#: Roughly what OpenAI's listing looked like on 2026-12-20: current GPT-6,
#: still-served GPT-5.x and 4.x, and the non-chat families around them.
OPENAI_LISTING = [
    ("gpt-6.3-astra", 1790000000), ("gpt-6.2-sol", 1785000000), ("gpt-6.1-terra", 1780000000),
    ("gpt-6-luna", 1770000000), ("gpt-6-astra", 1769000000), ("gpt-6.1-sol", 1779000000),
    # A specialised edition, newer than its base: production picked this for
    # every Instant and quick-voice turn on 2026-12-20.
    ("gpt-6-luna-healthcare", 1795000000), ("gpt-5.4", 1739000000),
    ("gpt-5.4-mini", 1740000000), ("gpt-5.4-nano", 1740000001), ("gpt-5.5-pro", 1750000000),
    ("gpt-4o", 1700000000), ("gpt-4o-2024-08-06", 1700000001), ("gpt-4.1-mini", 1710000000),
    ("gpt-3.5-turbo", 1600000000), ("gpt-4-turbo", 1650000000),
    ("text-embedding-3-small", 1690000000), ("whisper-1", 1600000000),
    ("gpt-4o-mini-transcribe", 1720000000), ("gpt-transcribe", 1780000000),
    ("tts-1", 1600000000), ("gpt-realtime-2.1", 1780000000), ("gpt-image-2", 1770000000),
    ("omni-moderation-latest", 1700000000), ("dall-e-3", 1600000000),
    ("ft:gpt-6-luna:acme::abc", 1790000001),
]
GROQ_LISTING = [
    ("openai/gpt-oss-120b", 1750000000), ("openai/gpt-oss-20b", 1750000000),
    ("whisper-large-v3-turbo", 1700000000), ("meta-llama/llama-guard-4-12b", 1740000000),
]


def _transport(seen: list[tuple[str, str]], status: int = 200) -> httpx.MockTransport:
    def handler(request: httpx.Request) -> httpx.Response:
        seen.append((request.url.host, request.headers.get("authorization", "")))
        if status != 200:
            return httpx.Response(status, json={"error": {"message": "nope"}})
        listing = GROQ_LISTING if request.url.host == "api.groq.com" else OPENAI_LISTING
        return httpx.Response(200, json={"data": [{"id": i, "created": c} for i, c in listing]})

    return httpx.MockTransport(handler)


class _upstream:
    """Point model_catalog's httpx at a fake provider."""

    def __init__(self, status: int = 200) -> None:
        self.seen: list[tuple[str, str]] = []
        self._status = status

    def __enter__(self) -> "_upstream":
        self._real = model_catalog.httpx.AsyncClient
        transport = _transport(self.seen, self._status)
        model_catalog.httpx.AsyncClient = lambda **kw: self._real(transport=transport, **kw)  # type: ignore[misc]
        model_catalog.reset()
        return self

    def __exit__(self, *_exc: object) -> None:
        model_catalog.httpx.AsyncClient = self._real  # type: ignore[misc]
        model_catalog.reset()


def _live(provider=OPENAI, key=VALID):
    return asyncio.run(model_catalog.live_models(provider, key))


# ── Which models are offered ────────────────────────────────────────────────
def test_only_chat_models_are_offered() -> None:
    with _upstream():
        ids = [m.id for m in _live() or []]
    for want in ("gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna", "gpt-5.4-mini", "gpt-4o"):
        check(f"offered: {want}", want in ids, str(ids))
    for unwanted in (
        "gpt-4o-2024-08-06", "gpt-5.5-pro", "gpt-3.5-turbo", "gpt-4-turbo", "text-embedding-3-small",
        "whisper-1", "gpt-4o-mini-transcribe", "gpt-transcribe", "tts-1", "gpt-realtime-2.1",
        "gpt-image-2", "omni-moderation-latest", "dall-e-3", "ft:gpt-6-luna:acme::abc",
    ):
        check(f"not offered: {unwanted}", unwanted not in ids)


def test_models_that_cannot_call_tools_are_not_offered() -> None:
    # The agent binds document and web search as tools on Chat Completions.
    with _upstream():
        ids = [m.id for m in _live() or []]
    check("gpt-6-astra hidden (no tools on Chat Completions)", "gpt-6-astra" not in ids)
    check("gpt-6.1-sol hidden (no tools on Chat Completions)", "gpt-6.1-sol" not in ids)


def test_newest_first_and_retiring_last() -> None:
    with _upstream():
        ids = [m.id for m in _live() or []]
    check("newest model first", ids[0] == "gpt-6-luna-healthcare", str(ids))
    retiring = [i for i in ids if i in model_catalog.RETIRING]
    check("retiring models sorted last", ids[-len(retiring):] == retiring, str(ids))


def test_retiring_models_carry_their_date() -> None:
    check("gpt-4o retirement date", describe(OPENAI, "gpt-4o").retires == "2027-01-14")
    check("current model has none", describe(OPENAI, "gpt-6-luna").retires is None)


def test_tiers() -> None:
    cases = {
        "gpt-6-luna": "fast", "gpt-5.4-nano": "fast", "gpt-6.1-terra": "balanced",
        "gpt-5.4-mini": "balanced", "gpt-6.2-sol": "capable", "openai/gpt-oss-20b": "fast",
        "openai/gpt-oss-120b": "capable", "grok-4.20-0309-non-reasoning": "fast", "grok-4.7": "capable",
    }
    for mid, tier in cases.items():
        check(f"{mid} is {tier}", model_catalog.tier_of(mid) == tier, model_catalog.tier_of(mid))


def test_other_providers_keep_their_own_ids() -> None:
    check("xAI dated id kept", is_chat_model(XAI, "grok-4-0709"))
    check("Groq gpt-oss kept", is_chat_model(GROQ, "openai/gpt-oss-120b"))
    check("Groq whisper dropped", not is_chat_model(GROQ, "whisper-large-v3-turbo"))
    check("Groq guard model dropped", not is_chat_model(GROQ, "meta-llama/llama-guard-4-12b"))


# ── Roles survive a retirement ──────────────────────────────────────────────
def test_a_retired_role_model_is_replaced_by_the_same_tier() -> None:
    with _upstream(), _config(
        INSTANT_MODEL="gpt-4.1-nano", QUICK_VOICE_MODEL="gpt-4.1-nano", VOICE_MODEL="gpt-4.1-mini",
        OPENAI_MODEL="gpt-4o", DEEP_MODEL="gpt-5", THINKING_MODEL="o3",
    ):
        m = resolve(OPENAI, _live())
    check("instant: retired nano -> gpt-6-luna", m.instant == "gpt-6-luna", m.instant)
    check("quick voice: retired nano -> gpt-6-luna", m.quick_voice == "gpt-6-luna", m.quick_voice)
    check("voice: still-listed gpt-4.1-mini kept", m.voice == "gpt-4.1-mini", m.voice)
    check("default: still-listed gpt-4o kept", m.default == "gpt-4o", m.default)
    check("deep: retired gpt-5 -> newest capable", m.deep == "gpt-6.3-astra", m.deep)
    check("thinking: replacement is a reasoning model",
          providers.is_reasoning_model(OPENAI, m.thinking), m.thinking)


def test_a_substitute_is_never_a_retiring_model_when_a_current_one_exists() -> None:
    with _upstream(), _config(VOICE_MODEL="gone-model"):
        m = resolve(OPENAI, _live())
    check("voice substitute is current", m.voice not in model_catalog.RETIRING, m.voice)
    check("voice substitute is the balanced tier", m.voice == "gpt-6.1-terra", m.voice)


def test_a_specialised_variant_is_never_picked_unasked() -> None:
    with _upstream(), _config(INSTANT_MODEL="gpt-4.1-nano", QUICK_VOICE_MODEL="gpt-4.1-nano"):
        live = _live()
        m = resolve(OPENAI, live)
    check("instant: base model, not the healthcare edition", m.instant == "gpt-6-luna", m.instant)
    check("quick voice: base model, not the healthcare edition", m.quick_voice == "gpt-6-luna", m.quick_voice)
    check("the variant is still offered to pick by hand", "gpt-6-luna-healthcare" in m.chat)
    check("a smaller size is not mistaken for a variant",
          not model_catalog._is_variant(describe(OPENAI, "gpt-5.4-mini"), live or []))


def test_configured_models_win_when_available() -> None:
    with _upstream():
        m = resolve(OPENAI, _live())
    want = providers.models(OPENAI)
    for role in ("default", "voice", "quick_voice", "instant", "deep", "thinking"):
        check(f"{role} keeps its configured {getattr(want, role)}", getattr(m, role) == getattr(want, role),
              getattr(m, role))


def test_the_allowlist_becomes_what_the_key_can_use() -> None:
    with _upstream():
        m = resolve(OPENAI, _live())
    check("live model allowed", "gpt-6.3-astra" in m.chat)
    check("non-chat model not allowed", "whisper-1" not in m.chat)
    req = ChatRequest(message="hi", model="gpt-6.3-astra")
    check("picking a live model runs it", _agent_profile(req, OPENAI, models=m)["model"] == "gpt-6.3-astra")
    req = ChatRequest(message="hi", model="whisper-1")
    check("picking an unlisted id is ignored",
          _agent_profile(req, OPENAI, models=m)["model"] == m.default)


def test_no_listing_means_config_unchanged() -> None:
    with _upstream(status=500):
        live = _live()
        check("failed listing reports unknown", live is None)
        check("...and config stands", resolve(OPENAI, live) == providers.models(OPENAI))
    with _config(LIVE_MODEL_LIST=False), _upstream() as up:
        check("listing off: no upstream call", _live() is None and up.seen == [])


# ── The key ─────────────────────────────────────────────────────────────────
def test_the_key_goes_only_to_its_own_provider() -> None:
    with _upstream() as up:
        _live(GROQ, GROQ_KEY)
        _live(OPENAI, VALID)
    check("Groq key listed at Groq", up.seen[0] == ("api.groq.com", f"Bearer {GROQ_KEY}"), str(up.seen[0][0]))
    check("OpenAI key listed at OpenAI", up.seen[1] == ("api.openai.com", f"Bearer {VALID}"), str(up.seen[1][0]))


def test_listing_is_cached_per_key_without_holding_the_key() -> None:
    with _upstream() as up:
        _live()
        _live()
        check("second call is served from cache", len(up.seen) == 1, str(len(up.seen)))
        _live(GROQ, GROQ_KEY)
        check("another key lists separately", len(up.seen) == 2)
        held = repr(dict(model_catalog._cache))
        check("cache holds no key", VALID not in held and GROQ_KEY not in held)


def test_a_failed_listing_is_not_retried_every_turn() -> None:
    with _upstream(status=503) as up:
        _live()
        _live()
    check("failure cached briefly", len(up.seen) == 1, str(len(up.seen)))


# ── The route ───────────────────────────────────────────────────────────────
def test_models_route_offers_the_live_list_and_names_auto() -> None:
    from .main import app

    with _upstream(), _config(
        REQUIRE_USER_API_KEY=False, PROVIDER="openai", OPENAI_API_KEY=VALID,
        REQUIRE_AUTH=False, INSTANT_MODEL="gpt-4.1-nano", RATE_LIMIT_ENABLED=False,
    ):
        body = TestClient(app).get("/models").json()
    check("source is live", body.get("source") == "live", str(body.get("source")))
    ids = [o["id"] for o in body.get("options", [])]
    check("options carry live ids", "gpt-6-luna" in ids and "whisper-1" not in ids, str(ids))
    check("Auto in instant names the replacement", body.get("auto", {}).get("instant") == "gpt-6-luna",
          str(body.get("auto")))
    gpt4o = next((o for o in body.get("options", []) if o["id"] == "gpt-4o"), {})
    check("retiring model flagged", gpt4o.get("retires") == "2027-01-14", str(gpt4o))


def test_models_route_falls_back_to_config_without_a_usable_key() -> None:
    from .main import app

    with _upstream() as up, _config(REQUIRE_USER_API_KEY=True, REQUIRE_AUTH=False, RATE_LIMIT_ENABLED=False):
        body = TestClient(app).get("/models").json()
    check("no key: config list", body.get("source") == "config" and body.get("models") == config.CHAT_MODELS,
          str(body.get("models")))
    check("no key: nothing sent upstream", up.seen == [])


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
    print(f"\n{'all passed' if not _failures else f'{_failures} failed'}")
    raise SystemExit(1 if _failures else 0)
