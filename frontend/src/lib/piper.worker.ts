/// <reference lib="webworker" />
/**
 * Piper text-to-speech, off the main thread.
 *
 * Synthesis is a few hundred milliseconds of CPU per sentence. On the main
 * thread that would stall the UI and, worse, the voice-activity detector that
 * decides whether the user is talking. Here it can't.
 *
 * The ONNX runtime is the copy the VAD already serves from /vad/ (same version,
 * so nothing new to download). The voice model and phonemizer come from public
 * CDNs and are cached in the browser's private file system by the library.
 */
import { TtsSession } from "@mintplex-labs/piper-tts-web";

export type PiperRequest =
  | { type: "load"; voiceId: string }
  | { type: "speak"; id: number; voiceId: string; text: string };

export type PiperResponse =
  | { type: "progress"; voiceId: string; loaded: number; total: number }
  | { type: "ready"; voiceId: string }
  | { type: "audio"; id: number; wav: ArrayBuffer }
  | { type: "error"; id?: number; voiceId: string; message: string };

const ctx = self as unknown as DedicatedWorkerGlobalScope;
const post = (msg: PiperResponse, transfer: Transferable[] = []) => ctx.postMessage(msg, transfer);

let session: TtsSession | null = null;
let sessionVoice = "";

async function sessionFor(voiceId: string): Promise<TtsSession> {
  if (session && sessionVoice === voiceId) return session;
  // The library keeps one global session and, asked for another voice, only
  // renames it: the old model would keep speaking. Drop it to load the new one.
  (TtsSession as unknown as { _instance: TtsSession | null })._instance = null;
  session = null;
  sessionVoice = voiceId;
  const created = await TtsSession.create({
    voiceId,
    progress: (p) => {
      // The library reports the model download and, for long text, inference
      // chunks through the same callback; only the download is progress here.
      if (p.url.endsWith(".onnx")) post({ type: "progress", voiceId, loaded: p.loaded, total: p.total });
    },
    wasmPaths: {
      onnxWasm: `${ctx.location.origin}/vad/`,
      piperData: TtsSession.WASM_LOCATIONS.piperData,
      piperWasm: TtsSession.WASM_LOCATIONS.piperWasm,
    },
  });
  if (sessionVoice !== voiceId) throw new Error("superseded by another voice");
  session = created;
  return created;
}

// One request at a time. A single ONNX session must not run two inferences at
// once, and a voice switch must not land in the middle of one.
let chain: Promise<unknown> = Promise.resolve();

ctx.onmessage = (event: MessageEvent<PiperRequest>) => {
  const msg = event.data;
  chain = chain.then(async () => {
    try {
      if (msg.type === "load") {
        await sessionFor(msg.voiceId);
        post({ type: "ready", voiceId: msg.voiceId });
      } else {
        const s = await sessionFor(msg.voiceId);
        const wav = await (await s.predict(msg.text)).arrayBuffer();
        post({ type: "audio", id: msg.id, wav }, [wav]);
      }
    } catch (e) {
      post({
        type: "error",
        id: msg.type === "speak" ? msg.id : undefined,
        voiceId: msg.voiceId,
        message: e instanceof Error ? e.message : String(e),
      });
    }
  });
};
