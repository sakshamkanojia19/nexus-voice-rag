/**
 * Barge-in: what happens when the user speaks over a reply.
 *
 * The looped microphone asks again about every ten seconds, so it always cuts
 * into the long reply below. The fake backend decides what that interruption
 * transcribes to, which is how each test picks the rule it exercises:
 *
 *   echo of the reply       ignored; the reply resumes and finishes
 *   lone garbled word       ignored; the reply resumes and finishes
 *   stop word               interrupts, even alone
 *   real question           interrupts; becomes the next turn; history is cut
 *                           to what the user actually heard
 *   echo + question mixed   the echo is cut, the question is kept
 *   transcription too slow  the pause gives up after 8 s and the reply resumes
 *
 * Every "ignored" test also checks that an interruption really was judged
 * during the reply, so it can't pass just because none happened.
 */
import { expect, test, type Page } from "@playwright/test";
import {
  ECHO_SENTENCE, LONG_ANSWER, QUESTION, blockNaturalVoice, callState, fakeBackend, instrument, naturalPlays, reply,
  spoken, startCall, startCallWithNaturalVoice, type Calls,
} from "./helpers";

const LAST_WORDS = "every single year";

/** Wait for the reply to be spoken and then end, by finishing or by being
 *  interrupted. Returns how many turns had been sent when it ended. */
async function replyEnds(page: Page, calls: Calls): Promise<{ endedAt: number; turns: number }> {
  const status = page.getByTestId("voice-status");
  await expect(status).toHaveAttribute("data-state", "speaking", { timeout: 45_000 });
  await expect(status).not.toHaveAttribute("data-state", "speaking", { timeout: 90_000 });
  return { endedAt: Date.now(), turns: calls.chat.length };
}

/** The reply played to its end and nothing the user "said" became a turn,
 *  although an interruption was judged while it played. */
async function expectIgnored(page: Page, calls: Calls, opts: { checkWords: boolean }) {
  await expect.poll(() => calls.chat.length, { timeout: 45_000 }).toBeGreaterThan(0);
  const { endedAt, turns } = await replyEnds(page, calls);
  expect(calls.bargeInAt, "an interruption was judged during the reply").not.toBeNull();
  expect(calls.bargeInAt!, "…while the reply was still playing").toBeLessThan(endedAt);
  expect(turns, "no new turn while the reply played").toBe(1);
  if (opts.checkWords) expect(await spoken(page), "the reply resumed and finished").toContain(LAST_WORDS);
}

/** The interruption stopped the reply and became the next turn. */
async function expectInterrupted(calls: Calls, message: string) {
  await expect.poll(() => calls.chat.length, { timeout: 60_000 }).toBeGreaterThan(1);
  expect(calls.chat[1].message).toBe(message);
  // The model gets the conversation so far: the first question...
  const history = calls.chat[1].conversation_history ?? [];
  expect(history.some((m) => m.role === "user" && m.content === QUESTION), "turn one is in turn two's history")
    .toBe(true);
  // ...and, as what it said, what the user heard rather than the whole reply.
  const said = [...history].reverse().find((m) => m.role === "assistant");
  expect(said, "the interrupted reply is in the history").toBeTruthy();
  expect(said!.content.length, "history cut to what was heard").toBeLessThan(LONG_ANSWER.length);
  expect(LONG_ANSWER.replace(/\s+/g, " ")).toContain(said!.content.replace(/\s+/g, " ").trim().slice(0, 30));
}

test.describe("barge-in on the system voice", () => {
  test.beforeEach(async ({ page }) => {
    await instrument(page);
    await blockNaturalVoice(page);
  });

  test("an echo of the reply is ignored, and the reply resumes and finishes", async ({ page }) => {
    const calls = await fakeBackend(page, { reply: reply(LONG_ANSWER), bargeIn: { transcript: ECHO_SENTENCE } });
    await startCall(page);
    await expectIgnored(page, calls, { checkWords: true });
  });

  test("a lone garbled word is ignored, and the reply resumes and finishes", async ({ page }) => {
    const calls = await fakeBackend(page, { reply: reply(LONG_ANSWER), bargeIn: { transcript: "hej" } });
    await startCall(page);
    await expectIgnored(page, calls, { checkWords: true });
  });

  test("a stop word interrupts, even on its own", async ({ page }) => {
    const calls = await fakeBackend(page, { reply: reply(LONG_ANSWER), bargeIn: { transcript: "Stop." } });
    await startCall(page);
    await expectInterrupted(calls, "Stop.");
  });

  test("a real question interrupts, and the history is cut to what was heard", async ({ page }) => {
    const calls = await fakeBackend(page, { reply: reply(LONG_ANSWER), bargeIn: { transcript: "What about Berlin?" } });
    await startCall(page);
    await expectInterrupted(calls, "What about Berlin?");
  });

  test("echo mixed with a question: the echo is cut, the question is kept", async ({ page }) => {
    const calls = await fakeBackend(page, {
      reply: reply(LONG_ANSWER),
      bargeIn: { transcript: `${ECHO_SENTENCE} What about Berlin?` },
    });
    await startCall(page);
    await expectInterrupted(calls, "What about Berlin?");
  });

  test("a pause waiting on slow transcription gives up after 8 s, and the reply resumes", async ({ page }) => {
    // Without the cap the reply stayed paused until the transcript came back,
    // and with a stuck transcription, for ever.
    const calls = await fakeBackend(page, {
      reply: reply(LONG_ANSWER),
      bargeIn: { transcript: "What about Berlin?", delayMs: 40_000 },
    });
    await startCall(page);
    await expect.poll(() => calls.chat.length, { timeout: 45_000 }).toBeGreaterThan(0);
    await expect.poll(() => calls.bargeInAt !== null, { timeout: 45_000 }).toBe(true);
    await expect.poll(() => spoken(page), { timeout: 60_000 }).toContain(LAST_WORDS);
    await expect.poll(() => callState(page), { timeout: 15_000 }).not.toBe("speaking");
    expect(Date.now() - calls.bargeInAt!, "finished before the slow transcript returned").toBeLessThan(40_000);
  });
});

test.describe("barge-in on the natural voice", () => {
  test.skip(!process.env.PIPER_E2E, "downloads ~60 MB per test; run with PIPER_E2E=1");
  test.setTimeout(300_000);
  test.beforeEach(async ({ page }) => instrument(page));

  test("an echo is ignored: the natural voice resumes where it paused and finishes", async ({ page }) => {
    const calls = await fakeBackend(page, { reply: reply(LONG_ANSWER), bargeIn: { transcript: ECHO_SENTENCE } });
    await startCallWithNaturalVoice(page);
    await expectIgnored(page, calls, { checkWords: false });
    expect(await naturalPlays(page), "spoken by the natural voice").toBeGreaterThan(0);
  });

  test("a real question interrupts the natural voice; history cut to what was heard", async ({ page }) => {
    const calls = await fakeBackend(page, { reply: reply(LONG_ANSWER), bargeIn: { transcript: "What about Berlin?" } });
    await startCallWithNaturalVoice(page);
    // No "natural audio played" check here: when the question lands before
    // the first clip is ready, the reply is rightly stopped before it starts.
    // The echo test above and voice.spec prove natural playback itself.
    await expectInterrupted(calls, "What about Berlin?");
  });
});
