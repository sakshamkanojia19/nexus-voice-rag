/**
 * Shared set-up for the voice end-to-end tests.
 *
 * Headless Chromium's microphone loops e2e/fixtures/question.wav: one second
 * of silence, "What is the capital of France?", six seconds of silence, again.
 * Everything the app asks of its API host is answered here, so the tests need
 * no server, key or network, and each test decides what the backend says.
 */
import { expect, type Page, type Route } from "@playwright/test";

const API = "http://api.test";
const ORIGIN = "http://localhost:5199";
export const QUESTION = "What is the capital of France?";
export const ANSWER = "Paris is the capital of France.";

// Shares no phrase with the question on purpose. A reply that contains the
// user's own words ("...the capital of France") makes their repeated question
// look like our voice echoing back, and the echo filter rightly ignores it.
export const LONG_ANSWER =
  "Sure, here is a longer answer for you. The city sits on the river Seine, up in the north. Around two " +
  "million people live there, and twelve million in the wider region. It is famous for museums, food and " +
  "a very long history, and visitors arrive from all over the world every single year.";
/** A whole sentence of LONG_ANSWER: what the mic would pick up as echo. */
export const ECHO_SENTENCE = "The city sits on the river Seine, up in the north.";

const CORS = {
  "access-control-allow-origin": ORIGIN,
  "access-control-allow-credentials": "true",
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
};

export type ChatEvent = Record<string, unknown>;

export interface ChatBody {
  message?: string;
  from_voice?: boolean;
  conversation_history?: { role: string; content: string }[];
}

export interface Calls {
  transcribeBytes: number[];
  chat: ChatBody[];
  /** When the first transcription after a reply began was requested. */
  bargeInAt: number | null;
}

export interface BackendOptions {
  reply: ChatEvent[];
  /**
   * What speech heard after the first turn transcribes to: the test's way of
   * choosing which barge-in rule fires. Defaults to the question again.
   */
  bargeIn?: { transcript: string; delayMs?: number };
  /** Answer /health with a 503 this many times first, like a backend that is
   *  still cold-starting. */
  healthFailures?: number;
}

export const reply = (text: string): ChatEvent[] => [
  { type: "meta", model: "gpt-6-luna", provider: "openai" },
  { type: "delta", text },
  { type: "done" },
];

/** Answers every request the app makes to its API host. */
export async function fakeBackend(page: Page, options: BackendOptions | ChatEvent[]): Promise<Calls> {
  const opts: BackendOptions = Array.isArray(options) ? { reply: options } : options;
  const calls: Calls = { transcribeBytes: [], chat: [], bargeInAt: null };
  let healthFailuresLeft = opts.healthFailures ?? 0;
  await page.route(`${API}/**`, async (route: Route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const json = (body: unknown) =>
      route.fulfill({ status: 200, contentType: "application/json", headers: CORS, body: JSON.stringify(body) });

    try {
      if (req.method() === "OPTIONS") return await route.fulfill({ status: 204, headers: CORS });
      if (path === "/health") {
        if (healthFailuresLeft > 0) {
          healthFailuresLeft -= 1;
          return await route.fulfill({ status: 503, headers: CORS, body: "starting" });
        }
        return await json({
          status: "ok", provider: "openai", chat_ok: true,
          auth: { supabase_configured: false, authenticated: false, required: false },
          byok: { accepted: true, required: false, requires_auth: false, server_key_available: true },
          stt_backend: "openai",
        });
      }
      if (path === "/models") {
        return await json({
          provider: "openai", models: ["gpt-6-luna"], source: "config", default: "gpt-6-luna",
          options: [{ id: "gpt-6-luna", tier: "fast", reasoning: true, retires: null }],
          auto: { instant: "gpt-6-luna", web: "gpt-6-luna", deep: "gpt-6-luna" },
        });
      }
      if (path === "/transcribe") {
        calls.transcribeBytes.push(req.postDataBuffer()?.length ?? 0);
        if (calls.chat.length === 0 || !opts.bargeIn) return await json({ text: QUESTION });
        calls.bargeInAt ??= Date.now();
        if (opts.bargeIn.delayMs) await new Promise((r) => setTimeout(r, opts.bargeIn!.delayMs));
        return await json({ text: opts.bargeIn.transcript });
      }
      if (path === "/chat") {
        calls.chat.push(req.postDataJSON());
        const body = opts.reply.map((e) => JSON.stringify(e)).join("\n") + "\n";
        return await route.fulfill({ status: 200, contentType: "application/x-ndjson", headers: CORS, body });
      }
      if (path === "/suggest") return await json({ suggestions: [] });
      if (path.startsWith("/conversations")) {
        return await json(req.method() === "GET" ? { conversations: [] } : { ok: true });
      }
      return await json({});
    } catch {
      // The page closed while a delayed answer was pending: nothing to answer.
    }
  });
  return calls;
}

/** Records what the app tries to say, by either engine, and every status the
 *  call screen shows, in order. Installed before the app loads. */
export async function instrument(page: Page): Promise<void> {
  // The app's own debug log, in the test output, with E2E_CONSOLE=1.
  const t0 = Date.now();
  page.on("console", (m) => {
    if (process.env.E2E_CONSOLE) console.log(`[browser +${((Date.now() - t0) / 1000).toFixed(1)}s ${m.type()}] ${m.text()}`);
  });
  await page.addInitScript(() => {
    const w = window as unknown as { __spoken: string[]; __natural: number; __statuses: string[] };
    w.__spoken = [];
    w.__natural = 0;
    w.__statuses = [];
    // The system voice, made silent. On Windows Chrome hands speech to the OS,
    // which --mute-audio doesn't reach, so the test machine would talk out
    // loud. This stand-in keeps the real contract (start, then end after
    // roughly the time the words take) without a sound.
    const synth = window.speechSynthesis;
    if (synth) {
      let current: SpeechSynthesisUtterance | null = null;
      let timer = 0;
      const finish = (u: SpeechSynthesisUtterance, type: "end" | "error") => {
        if (current !== u) return;
        current = null;
        if (type === "end") u.onend?.(new Event("end") as SpeechSynthesisEvent);
        else u.onerror?.(Object.assign(new Event("error"), { error: "interrupted" }) as SpeechSynthesisErrorEvent);
      };
      Object.defineProperty(synth, "speaking", { get: () => current !== null });
      Object.defineProperty(synth, "pending", { get: () => false });
      Object.defineProperty(synth, "paused", { get: () => false });
      synth.speak = (u: SpeechSynthesisUtterance) => {
        if (!u.text) return;
        w.__spoken.push(u.text);
        if (current) finish(current, "error");
        current = u;
        u.onstart?.(new Event("start") as SpeechSynthesisEvent);
        // One word every 300 ms, each announced the way Chrome's voices do
        // (a boundary event carrying its character index), so a pause resumes
        // from the word it stopped at rather than the start of the sentence.
        const wordStarts = [...u.text.matchAll(/\S+/g)].map((m) => m.index ?? 0);
        let i = 0;
        const step = () => {
          if (current !== u) return;
          if (i >= wordStarts.length) return finish(u, "end");
          u.onboundary?.(Object.assign(new Event("boundary"), { charIndex: wordStarts[i], name: "word" }) as SpeechSynthesisEvent);
          i++;
          timer = window.setTimeout(step, 300);
        };
        step();
      };
      synth.cancel = () => {
        window.clearTimeout(timer);
        if (current) finish(current, "error");
      };
      synth.pause = () => {};
      synth.resume = () => {};
    }
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
      if (this.src.startsWith("blob:")) w.__natural++;
      return play.call(this);
    };
    new MutationObserver(() => {
      const el = document.querySelector('[data-testid="voice-status"]');
      const text = el?.textContent?.trim();
      if (text && w.__statuses[w.__statuses.length - 1] !== text) w.__statuses.push(text);
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
}

export const statuses = (page: Page) =>
  page.evaluate(() => (window as unknown as { __statuses: string[] }).__statuses);
export const spoken = (page: Page) =>
  page.evaluate(() => (window as unknown as { __spoken: string[] }).__spoken.join(" "));
export const naturalPlays = (page: Page) =>
  page.evaluate(() => (window as unknown as { __natural: number }).__natural);
/** The call's real state (idle | listening | understanding | thinking | speaking). */
export const callState = (page: Page) => page.getByTestId("voice-status").getAttribute("data-state");

export async function startCall(page: Page): Promise<void> {
  await page.goto("/chat");
  await page.getByRole("button", { name: "Start live voice chat" }).click();
  await expect(page.getByTestId("voice-status")).toHaveText("Listening…", { timeout: 20_000 });
}

/** The natural voice is ~60 MB from a CDN: kept out of the offline tests, so
 *  they exercise the system voice and the fallback to it. */
export async function blockNaturalVoice(page: Page): Promise<void> {
  await page.route(/huggingface\.co|cdn\.jsdelivr\.net/, (r) => r.abort());
}

/**
 * Start a call on the natural voice, with it downloaded first, so a reply is
 * never on the system voice merely because the download was still running.
 */
export async function startCallWithNaturalVoice(page: Page): Promise<void> {
  await page.goto("/chat");
  // Pick the voice from the composer's speech menu, which starts its download,
  // and wait for it before the call: started first, the opening reply would
  // rightly use the system voice while the download finished.
  await page.getByRole("button", { name: "Speech settings" }).click();
  await page.getByRole("button", { name: /Natural · Female/ }).click();
  await expect(page.getByText("Ready").first()).toBeVisible({ timeout: 240_000 });
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Start live voice chat" }).click();
  await expect(page.getByTestId("voice-status")).toHaveText("Listening…", { timeout: 20_000 });
}
