/**
 * End-to-end voice tests: a recorded question is played into headless
 * Chromium as its microphone, and the app has to hear it, answer it, speak the
 * answer and come back to listening. The backend is faked in each test (see
 * e2e/voice.spec.ts), so this runs offline and needs no API key.
 *
 *   npx playwright test            # the offline suite (CI)
 *   PIPER_E2E=1 npx playwright test # also the natural voice, which downloads it
 */
import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";

const PORT = 5199;
const question = fileURLToPath(new URL("./e2e/fixtures/question.wav", import.meta.url));

export default defineConfig({
  testDir: "./e2e",
  timeout: 120_000,
  // The whole run, so a hang fails fast instead of holding a CI runner.
  globalTimeout: 10 * 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    permissions: ["microphone"],
    launchOptions: {
      args: [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        // Looped: the question repeats every ~10 s (1 s silence, the question,
        // 6 s silence). Played once, it could pass before the voice detector
        // had finished loading, and the test would fail on timing alone.
        `--use-file-for-fake-audio-capture=${question}`,
        "--autoplay-policy=no-user-gesture-required",
        // Silent: replies still "play" (events, timing, the orb) but nothing
        // comes out of the speakers of whoever runs the tests.
        "--mute-audio",
      ],
    },
  },
  webServer: {
    // A production build, not the dev server: what users get, Piper worker
    // included. The dev server also re-bundles dependencies it discovers late
    // and reloads the page, which wiped a call mid-test on a cold start.
    command: `npx vite build --outDir dist-e2e --emptyOutDir && npx vite preview --outDir dist-e2e --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: false,
    timeout: 240_000,
    env: {
      // Every request to this host is answered by the test's fake backend.
      VITE_API_URL: "http://api.test",
      // Headless Chromium has no Google speech service, so the browser's own
      // recognizer can't run here. Whisper (/transcribe) is the path under test.
      VITE_STT_MODE: "whisper",
      VITE_SUPABASE_URL: "",
      VITE_SUPABASE_ANON_KEY: "",
      VITE_DEBUG: "true",
    },
  },
});
