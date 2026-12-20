"""OpenAI reasoning models must be able to call tools.

Run: python -m backend.agent_responses_test

What broke: Chat Completions answers "Function tools with reasoning_effort
are not supported for gpt-5.5" (HTTP 400), so every Web or Deep turn on a
current OpenAI model failed. The fix sends OpenAI reasoning models through the
Responses API. This file plays OpenAI's /v1/responses with an httpx
MockTransport, so it runs offline: a first round that reasons and calls a
tool, a second that answers, and checks on what the app sent each time.
"""
from __future__ import annotations

import asyncio
import json

import httpx
from langchain_core.messages import HumanMessage
from langchain_core.tools import StructuredTool

from . import agent
from .agent import _LLM_CACHE, _get_llm
from .credentials_test import VALID
from .providers import GROQ, OPENAI, XAI

_failures = 0


def check(name: str, ok: bool, detail: str = "") -> None:
    global _failures
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"  -> {detail}" if not ok and detail else ""))
    if not ok:
        _failures += 1


def _sse(events: list[dict]) -> bytes:
    out = []
    for i, e in enumerate(events):
        e = {**e, "sequence_number": i}
        out.append(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n")
    return "".join(out).encode()


def _response(rid: str, output: list[dict], status: str = "completed") -> dict:
    return {
        "id": rid, "object": "response", "created_at": 1790000000, "model": "gpt-5.5",
        "status": status, "output": output if status == "completed" else [],
        "parallel_tool_calls": True, "tool_choice": "auto", "tools": [],
        "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15,
                  "input_tokens_details": {"cached_tokens": 0},
                  "output_tokens_details": {"reasoning_tokens": 3}},
    }


REASONING = {"type": "reasoning", "id": "rs_1", "summary": []}
CALL = {"type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "search_web",
        "arguments": json.dumps({"query": "nexus status"}), "status": "completed"}
ANSWER = {"type": "message", "id": "msg_1", "role": "assistant", "status": "completed",
          "content": [{"type": "output_text", "text": "All good.", "annotations": []}]}


def _round_one() -> bytes:
    return _sse([
        {"type": "response.created", "response": _response("resp_1", [], "in_progress")},
        {"type": "response.output_item.added", "output_index": 0, "item": REASONING},
        {"type": "response.output_item.done", "output_index": 0, "item": REASONING},
        {"type": "response.output_item.added", "output_index": 1, "item": {**CALL, "arguments": "", "status": "in_progress"}},
        {"type": "response.function_call_arguments.delta", "output_index": 1, "item_id": "fc_1", "delta": CALL["arguments"]},
        {"type": "response.function_call_arguments.done", "output_index": 1, "item_id": "fc_1", "arguments": CALL["arguments"]},
        {"type": "response.output_item.done", "output_index": 1, "item": CALL},
        {"type": "response.completed", "response": _response("resp_1", [REASONING, CALL])},
    ])


def _round_two() -> bytes:
    part = {"type": "output_text", "text": "", "annotations": []}
    return _sse([
        {"type": "response.created", "response": _response("resp_2", [], "in_progress")},
        {"type": "response.output_item.added", "output_index": 0, "item": {**ANSWER, "content": [], "status": "in_progress"}},
        {"type": "response.content_part.added", "output_index": 0, "item_id": "msg_1", "content_index": 0, "part": part},
        {"type": "response.output_text.delta", "output_index": 0, "item_id": "msg_1", "content_index": 0, "delta": "All good."},
        {"type": "response.output_text.done", "output_index": 0, "item_id": "msg_1", "content_index": 0, "text": "All good."},
        {"type": "response.output_item.done", "output_index": 0, "item": ANSWER},
        {"type": "response.completed", "response": _response("resp_2", [ANSWER])},
    ])


class _FakeOpenAI:
    """Swap agent.ChatOpenAI for one whose HTTP goes to a fake server."""

    def __init__(self) -> None:
        self.requests: list[tuple[str, dict]] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content or b"{}")
        self.requests.append((request.url.path, body))
        if request.url.path.endswith("/chat/completions"):
            # What OpenAI now answers when tools meet reasoning on this API.
            return httpx.Response(400, json={"error": {
                "message": "Function tools with reasoning_effort are not supported for gpt-5.5 "
                           "in /v1/chat/completions.", "type": "invalid_request_error"}})
        first = sum(1 for p, _ in self.requests if p.endswith("/responses")) == 1
        return httpx.Response(200, content=_round_one() if first else _round_two(),
                              headers={"content-type": "text/event-stream"})

    def __enter__(self) -> "_FakeOpenAI":
        self._real = agent.ChatOpenAI
        transport = httpx.MockTransport(self.handler)
        real = self._real

        def make(**kw):
            return real(http_async_client=httpx.AsyncClient(transport=transport), **kw)

        agent.ChatOpenAI = make  # type: ignore[assignment]
        _LLM_CACHE.clear()
        return self

    def __exit__(self, *_exc: object) -> None:
        agent.ChatOpenAI = self._real  # type: ignore[assignment]
        _LLM_CACHE.clear()


def _search_tool(seen: list[str]) -> StructuredTool:
    async def search_web(query: str) -> str:
        seen.append(query)
        return "[1] Nexus is up."

    return StructuredTool.from_function(coroutine=search_web, name="search_web",
                                        description="Search the web.")


def test_openai_reasoning_models_use_the_responses_api() -> None:
    for model in ("gpt-5.5", "gpt-6-luna", "gpt-6.2-sol", "o4-mini"):
        check(f"{model}: Responses API", _get_llm(model, None, VALID, OPENAI).use_responses_api is True)
    check("gpt-4o (no reasoning): Chat Completions kept",
          _get_llm("gpt-4o", None, VALID, OPENAI).use_responses_api is not True)
    check("xAI: never the Responses API",
          _get_llm("grok-4.7", None, "xai-" + "A1b2C3d4E5f6G7h8" * 5, XAI).use_responses_api is False)
    check("Groq: never the Responses API",
          _get_llm("openai/gpt-oss-120b", None, "gsk_" + "Z9y8X7w6V5u4T3s2" * 3, GROQ).use_responses_api is False)


def test_a_tool_turn_on_a_reasoning_model_completes() -> None:
    seen: list[str] = []
    with _FakeOpenAI() as fake:
        events = asyncio.run(_collect(seen))
    paths = [p for p, _ in fake.requests]
    check("no request went to /chat/completions", not any(p.endswith("/chat/completions") for p in paths), str(paths))
    check("two rounds on /responses", sum(p.endswith("/responses") for p in paths) == 2, str(paths))

    first = fake.requests[0][1]
    check("tools and reasoning sent together", bool(first.get("tools")) and first.get("reasoning", {}).get("effort") == "low",
          json.dumps({k: first.get(k) for k in ("tools", "reasoning")})[:300])
    check("no temperature sent to a reasoning model", "temperature" not in first)

    check("the tool ran with the model's query", seen == ["nexus status"], str(seen))
    check("the user saw the tool step", any(e.get("type") == "tool" for e in events), str(events))
    answer = "".join(e.get("text", "") for e in events if e.get("type") == "delta")
    check("the answer streamed", answer == "All good.", repr(answer))

    second = fake.requests[1][1] if len(fake.requests) > 1 else {}
    items = second.get("input", [])
    kinds = [i.get("type") for i in items if isinstance(i, dict)]
    check("round two carries the reasoning item back", "reasoning" in kinds, str(kinds))
    check("...then the function call", "function_call" in kinds, str(kinds))
    out = next((i for i in items if isinstance(i, dict) and i.get("type") == "function_call_output"), {})
    check("...and the tool's result, matched by call id",
          out.get("call_id") == "call_1" and "Nexus is up" in str(out.get("output")), str(out)[:200])


async def _collect(seen: list[str]) -> list[dict]:
    return [ev async for ev in agent.agent_stream(
        [HumanMessage(content="is nexus working?")], "You are Nexus.", [_search_tool(seen)],
        max_iterations=3, model="gpt-5.5", api_key=VALID, provider=OPENAI,
    )]


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
    print(f"\n{'all passed' if not _failures else f'{_failures} failed'}")
    raise SystemExit(1 if _failures else 0)
