# Voice upgrade: decisions

Started 2026-12-20. A record of what was asked, what was decided, and why.

## The current voice stack

| Stage | Engine | Runs on |
|---|---|---|
| Hearing when you speak (VAD) | Silero VAD v5 | The user's browser |
| Speech to text (STT) | Local: Whisper large-v3-turbo on GPU · Production: OpenAI `gpt-4o-mini-transcribe` on the user's own key | The developer's PC / OpenAI |
| Reply voice (TTS) | The browser's built-in voices (the names in the voice menu, like "Sage", are personas for them) | The user's browser |

Silero v5 is the VAD Pipecat itself ships with, and Whisper large-v3-turbo is
among the strongest open STT models, so neither needed replacing. The reply
voice is the weak stage: built-in browser voices sound synthetic, and Chrome's
engine can miss its "finished speaking" event, which leaves the call screen on
"Speaking…" and waiting to be interrupted instead of listening.

## Questions and answers

### 1. How big a change?

| Option | Summary |
|---|---|
| **Targeted upgrade** ✅ chosen | Fix the stuck "Speaking" state; replace the browser voice with an open-source neural voice. Keep Silero and Whisper. Same architecture, no new paid service. |
| Pipecat, open-source services | Rebuild voice as a server-side Pipecat pipeline. A large rewrite; Cloud Run has no GPU, so server-side Whisper would be slow in production. |
| Pipecat + Deepgram | Lowest latency, but Deepgram is paid per minute, closed source, and needs its own key, which breaks the open-source, bring-your-own-key path. |

### 2. Which open-source voice?

| Option | Quality | Download (once, then cached) | Speed on CPU |
|---|---|---|---|
| Piper | Natural, slightly flat | ~60 MB per voice | Starts almost instantly |
| Kokoro-82M | Noticeably more human | ~90 MB | Slower first words without WebGPU |
| Both | User picks in the voice menu | Only the chosen one downloads | Default Piper |

**Follow-up asked:** *Will this put load on Cloud Run, for one voice or both?*

**Answer: no.** Either voice runs inside the user's browser, on the user's
device. The model file downloads once from a public CDN and is cached by the
browser. The backend never generates audio, so Cloud Run load and cost do not
change whichever option is chosen. This machine's Chrome reports no WebGPU
("No available adapters"), so the voice will run on the CPU, where Piper is the
faster of the two.

**Decision: Piper** ✅, for its speed on CPU. The browser's built-in voice
stays as an automatic fallback, for a language Piper has no voice for or a
device where the model can't load.

### 3. A real regression test for listening?

| Option | Summary |
|---|---|
| **Install Playwright** ✅ chosen | Headless Chromium (~300 MB, dev-only, never shipped). Plays a recorded voice into the app as a fake microphone and checks that it is transcribed, answered, spoken, and returns to listening. Runs in CI. |
| Unit tests only | No install; voice logic tested in Node, microphone checked by hand. |
