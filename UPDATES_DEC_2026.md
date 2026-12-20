# Nexus: update log (through December 2026)

What changed, why, and how it was verified, in one place. The commit messages
carry the full detail; decisions behind the voice work are in
[VOICE_UPGRADE.md](VOICE_UPGRADE.md).

| Date | Area | Change |
|---|---|---|
| 2026-10-17 | Foundation | Voice + RAG assistant: Whisper STT, Silero VAD, agentic chat with document and web search, BYOK |
| 2026-10-18 | Voice | Faster turns, fewer phantom transcripts, quicker web search, smoother chat streaming |
| 2026-10-18 | Voice | Whisper prompt echoes caught on both client and server |
| 2026-12-12 | Security | Per-caller rate limits on every route that spends |
| 2026-12-12 | Scaling | Document-name cache expires and is bounded |
| 2026-12-20 | Models | Model picker built from the caller's own key; current OpenAI models |
| 2026-12-20 | Models | Tool calls on reasoning models via the Responses API |
| 2026-12-20 | Voice | On-device natural voice (Piper), a call that always returns to listening, end-to-end voice tests |
| 2026-12-20 | Chat | Conversation history reaches the model on every turn |
| 2026-12-20 | Voice | Every barge-in rule verified in a real browser, on both voices |

---

## October: foundation and voice latency

**Foundation (`4b8b9f9`).** Live voice calls and text chat over the same agent:
Silero VAD in the browser, Whisper large-v3-turbo on GPU (hosted Whisper on
the user's own key in production), and an agent that searches the user's
documents (Qdrant) and the web, citing sources. Users bring their own OpenAI,
xAI or Groq key; it is never stored and only ever sent to its own provider.

**Voice latency and accuracy (`68c11f4`).**
- Whisper decides the final transcript whenever it is fast, fixing misheard
  acronyms and accented English.
- Hosted Whisper runs the same hallucination filter as the local path.
- GPU warm-up decodes a real clip: first decode on a GTX 1650 Ti went from
  15.9 s to 1.6 s.
- Pause detection: a greeting turn went from ~12 s to 1.2 s; barge-in, from
  the user's last word to the request, from 3.6 s to 2.5 s.

**Prompt echoes (`ef21bad`).** On short audio Whisper could read its own
prompt back in a loop. Both filters now catch a short transcript repeating one
prompt word three or more times.

## 12 December: rate limits and cache

**Per-caller rate limits (`9ed6472`).** Chat, voice turns over the socket,
uploads (counted per file), transcription, autocomplete and history sync each
have a per-minute budget. Signed-in callers are counted per account, anonymous
ones per IP, so clearing cookies doesn't reset the budget, and a forged
`X-Forwarded-For` is ignored beyond the configured proxies. Over the limit is
a 429 with `Retry-After`. 28 checks in `ratelimit_test`.

**Document-name cache (`bb69369`).** The per-account list of document names
expires after 30 seconds and holds at most 4,096 accounts, so behind a load
balancer a file uploaded through one instance shows up on the others.

## 20 December: models

**Model picker from the caller's key (`cc742c7`).** OpenAI retires models on
its own schedule (`gpt-4.1-nano` on 23 Oct, the GPT-5 family on 11 Dec, GPT-4o
and GPT-4.1 on 14 Jan 2027). The backend now asks the provider which chat
models the paying key can use (`GET /models`, cached ten minutes per key
digest; the key itself is never cached):
- The picker offers exactly that list, grouped Fast / Balanced / Most capable,
  with shutdown dates on retiring models, search and keyboard navigation.
- A configured model that has been retired is swapped for the nearest current
  model of the same tier, so a retirement degrades instead of failing turns.
- Defaults moved to the GPT-6 family: `gpt-6.1-terra` for chat, `gpt-6-luna`
  for voice and Instant, `gpt-6.2-sol` for Deep research and Thinking.
- 72 checks in `model_catalog_test`.

**Reasoning models with tools (`aa000e1`).** OpenAI's current reasoning models
refuse function tools together with reasoning on Chat Completions, which the
agent always binds for search. They now run on the Responses API, with each
round's reasoning carried into the next. Automatic substitution also prefers a
base model over a specialised edition (`gpt-6-luna` over
`gpt-6-luna-healthcare`). An offline test plays `/v1/responses` end to end.

## 20 December: voice

**On-device natural voice (Piper).** Replies are read by a neural voice that
runs in the user's browser, in a Web Worker so it can't stall the UI or the
voice detector:
- ~60 MB per voice, downloaded once from a public CDN and cached; no load on
  the backend.
- English (female and male), Spanish, French, German, Arabic and Chinese.
  Other languages, and any sentence whose voice is still downloading, use the
  system voice automatically.
- The orb follows the real loudness of the audio.
- Talking over a reply pauses it mid-word and resumes it exactly there if the
  interruption was a false alarm.

**A call that always returns to listening.**
- A reply that failed mid-stream now ends its spoken stream; it used to leave
  the call on "Speaking…" for good.
- A paused reply resumes once the user is actually silent. The check used to
  treat the always-open microphone of a live call as the user still talking,
  so a rejected interruption held the reply forever. No pause can now last
  longer than 8 seconds.
- A watchdog leaves the speaking state when nothing is playing or being
  synthesized.

**Conversation history on every turn.** `send()` built the request's history
inside a React state updater, which React may defer to its next render; the
request was serialized first, so turns reached the model with an empty
`conversation_history`. History is now read from a synchronous copy of the
conversation, which also carries an interrupted reply's cut. A test fails if
turn two arrives without turn one.

**End-to-end voice tests (Playwright).** A recorded question is played into
headless Chromium as its microphone, against a production build:

| Test | Checks |
|---|---|
| Heard and answered | Real audio reaches transcription, the transcript is the turn, the reply is spoken, the call listens again |
| Failure mid-sentence | The call leaves the speaking state; fails if the fix is removed |
| Talking over a reply | The reply stops and the interruption becomes the next turn |
| Natural voice | Downloads the voice, speaks with it, and can be interrupted (opt-in, `PIPER_E2E=1`) |

**Barge-in, rule by rule** (`e2e/barge-in.spec.ts`). The fake backend decides
what an interruption transcribes to, so each rule is triggered exactly:

| Interruption | Expected | System voice | Natural voice |
|---|---|---|---|
| An echo of the reply | Ignored; the reply resumes and finishes | ✅ | ✅ |
| A lone garbled word ("hej") | Ignored; the reply resumes and finishes | ✅ | |
| A stop word ("Stop.") | Interrupts, even alone | ✅ | |
| A real question | Interrupts; becomes the next turn; history cut to what was heard | ✅ | ✅ |
| Echo + question in one transcript | The echo is cut, the question is kept | ✅ | |
| Transcription that never returns | The pause gives up after 8 s; the reply resumes | ✅ | |

Each "ignored" test also checks that an interruption really was judged while
the reply played, and the history and 8-second tests were confirmed to fail
with their fixes removed.

---

## Running the checks

```bash
# backend
python -m backend.ratelimit_test
python -m backend.model_catalog_test
python -m backend.agent_responses_test
# (and the rest, listed in CONTRIBUTING.md)

# frontend
cd frontend
npm run lint && npm test
npm run test:e2e              # voice, end to end
PIPER_E2E=1 npm run test:e2e  # plus the natural voice (downloads ~60 MB)
```
