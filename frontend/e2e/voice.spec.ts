/**
 * The listening pipeline, end to end, in a real browser.
 *
 * Headless Chromium's microphone plays e2e/fixtures/question.wav ("What is the
 * capital of France?"): one second of silence, the question, then silence.
 * Each test checks a stage the user would notice if it broke:
 *
 *   heard       the voice detector caught real speech and sent real audio
 *   understood  the transcript became the voice turn's message
 *   answered    the reply was spoken aloud
 *   listening   the call came back to listening afterwards, the failure
 *               behind "it stopped listening to me"
 *
 * The backend is faked per test, so this needs no server, key or network.
 */
import { expect, test } from "@playwright/test";
import {
  ANSWER, LONG_ANSWER, QUESTION, blockNaturalVoice, fakeBackend, instrument, naturalPlays, spoken, startCall,
  startCallWithNaturalVoice, statuses,
} from "./helpers";

test("a spoken question is heard, answered aloud, and the call listens again", async ({ page }) => {
  await instrument(page);
  await blockNaturalVoice(page);
  const calls = await fakeBackend(page, [
    { type: "meta", model: "gpt-6-luna", provider: "openai" },
    { type: "delta", text: ANSWER },
    { type: "done" },
  ]);
  await startCall(page);

  // Heard: real audio reached /transcribe. The app may send an early,
  // speculative clip while the user is still talking, so the full utterance
  // is the largest upload, not necessarily the first.
  await expect.poll(() => calls.transcribeBytes.length, { timeout: 30_000 }).toBeGreaterThan(0);
  await expect
    .poll(() => Math.max(...calls.transcribeBytes), {
      timeout: 15_000,
      message: "audio sent for transcription (bytes per upload)",
    })
    .toBeGreaterThan(8_000);

  // Understood: the transcript is the turn's message, sent as a voice turn.
  await expect.poll(() => calls.chat.length, { timeout: 15_000 }).toBeGreaterThan(0);
  expect(calls.chat[0].message).toBe(QUESTION);
  expect(calls.chat[0].from_voice).toBe(true);

  // Answered aloud.
  await expect.poll(() => spoken(page), { timeout: 15_000 }).toContain("Paris");

  // Listening again, and only after having spoken.
  await expect(page.getByTestId("voice-status")).toHaveText("Listening…", { timeout: 20_000 });
  const seen = await statuses(page);
  const spokeAt = seen.findIndex((s) => s.startsWith("Speaking"));
  expect(spokeAt, `statuses: ${seen.join(" → ")}`).toBeGreaterThan(-1);
  expect(seen.slice(spokeAt).includes("Listening…"), `statuses: ${seen.join(" → ")}`).toBe(true);
});

test("a reply that fails mid-sentence doesn't strand the call on Speaking…", async ({ page }) => {
  await instrument(page);
  await blockNaturalVoice(page);
  const calls = await fakeBackend(page, [
    { type: "meta", model: "gpt-6-luna", provider: "openai" },
    { type: "delta", text: "Paris is the capital, and" },
    { type: "error", message: "upstream dropped the connection" },
  ]);
  await startCall(page);
  await expect.poll(() => calls.chat.length, { timeout: 45_000 }).toBeGreaterThan(0);

  // What arrived is still spoken, and the call returns to the user. Asserted
  // on the call's state, not its label: after a failure the label shows the
  // error, which would hide a call still stuck speaking underneath.
  await expect.poll(() => spoken(page), { timeout: 15_000 }).toContain("Paris");
  await expect(page.getByTestId("voice-status")).toHaveAttribute("data-state", "speaking", { timeout: 10_000 });
  await expect(page.getByTestId("voice-status")).not.toHaveAttribute("data-state", "speaking", { timeout: 20_000 });
});

test("talking over a long reply stops it and the new question is taken", async ({ page }) => {
  await instrument(page);
  await blockNaturalVoice(page);
  // The microphone repeats the question about every ten seconds, so it asks
  // again in the middle of this reply, the way a user cuts in.
  const calls = await fakeBackend(page, [
    { type: "meta", model: "gpt-6-luna", provider: "openai" },
    { type: "delta", text: LONG_ANSWER },
    { type: "done" },
  ]);
  await startCall(page);
  await expect.poll(() => calls.chat.length, { timeout: 45_000 }).toBeGreaterThan(0);
  await expect(page.getByTestId("voice-status")).toHaveAttribute("data-state", "speaking", { timeout: 15_000 });
  // The interruption is heard and becomes the next turn.
  await expect.poll(() => calls.chat.length, { timeout: 45_000 }).toBeGreaterThan(1);
});

test("natural voice: downloads, speaks the reply, and can be interrupted", async ({ page }) => {
  test.skip(!process.env.PIPER_E2E, "downloads ~60 MB; run with PIPER_E2E=1");
  test.setTimeout(300_000);
  await instrument(page);
  const calls = await fakeBackend(page, [
    { type: "meta", model: "gpt-6-luna", provider: "openai" },
    { type: "delta", text: LONG_ANSWER },
    { type: "done" },
  ]);
  await startCallWithNaturalVoice(page);

  await expect.poll(() => calls.chat.length, { timeout: 60_000 }).toBeGreaterThan(0);
  await expect.poll(() => naturalPlays(page), { timeout: 30_000 }).toBeGreaterThan(0);
  // Talking over the natural voice works the same: it stops, and the
  // interruption becomes the next turn.
  await expect.poll(() => calls.chat.length, { timeout: 60_000 }).toBeGreaterThan(1);
});
