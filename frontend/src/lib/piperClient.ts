/** The main thread's handle on the Piper worker: load a voice, synthesize a
 *  sentence, and report download progress to whoever is listening. */
import type { PiperRequest, PiperResponse } from "./piper.worker";
import { debugLog } from "./config";

export type PiperState = "idle" | "downloading" | "ready" | "failed";

export interface PiperStatus {
  state: PiperState;
  /** 0..1 while downloading. */
  progress: number;
}

type Listener = () => void;

class PiperClient {
  private worker: Worker | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (wav: ArrayBuffer) => void; reject: (e: Error) => void }>();
  private statuses = new Map<string, PiperStatus>();
  private listeners = new Set<Listener>();
  private ready = new Set<string>();

  /** Needs module workers and WebAssembly; every current browser has both. */
  readonly supported =
    typeof window !== "undefined" && typeof Worker !== "undefined" && typeof WebAssembly === "object";

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const w = new Worker(new URL("./piper.worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (e: MessageEvent<PiperResponse>) => this.onMessage(e.data);
    w.onerror = (e) => {
      // The worker itself died (failed to load, out of memory). Every waiting
      // request fails over to the system voice, and the next call starts fresh.
      debugLog("piper worker crashed", e.message);
      for (const p of this.pending.values()) p.reject(new Error("Piper worker crashed"));
      this.pending.clear();
      for (const [id, s] of this.statuses) if (s.state !== "ready") this.setStatus(id, { state: "failed", progress: 0 });
      this.worker?.terminate();
      this.worker = null;
      this.ready.clear();
    };
    this.worker = w;
    return w;
  }

  private onMessage(msg: PiperResponse): void {
    if (msg.type === "progress") {
      this.setStatus(msg.voiceId, {
        state: "downloading",
        progress: msg.total ? Math.min(1, msg.loaded / msg.total) : 0,
      });
    } else if (msg.type === "ready") {
      this.ready.add(msg.voiceId);
      this.setStatus(msg.voiceId, { state: "ready", progress: 1 });
      debugLog("piper voice ready", msg.voiceId);
    } else if (msg.type === "audio") {
      this.pending.get(msg.id)?.resolve(msg.wav);
      this.pending.delete(msg.id);
    } else if (msg.type === "error") {
      debugLog("piper error", msg.voiceId, msg.message);
      if (msg.id !== undefined) {
        this.pending.get(msg.id)?.reject(new Error(msg.message));
        this.pending.delete(msg.id);
      } else {
        this.setStatus(msg.voiceId, { state: "failed", progress: 0 });
      }
    }
  }

  private setStatus(voiceId: string, status: PiperStatus): void {
    this.statuses.set(voiceId, status);
    for (const l of this.listeners) l();
  }

  status(voiceId: string): PiperStatus {
    return this.statuses.get(voiceId) ?? { state: "idle", progress: 0 };
  }

  readyVoices(): ReadonlySet<string> {
    return this.ready;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Download and initialise a voice. Safe to call repeatedly. */
  load(voiceId: string): void {
    if (!this.supported) return;
    const s = this.status(voiceId).state;
    if (s === "ready" || s === "downloading") return;
    this.setStatus(voiceId, { state: "downloading", progress: 0 });
    this.ensureWorker().postMessage({ type: "load", voiceId } satisfies PiperRequest);
  }

  /** WAV bytes for `text` in `voiceId`. Rejects rather than hangs: the caller
   *  falls back to the system voice. */
  synthesize(voiceId: string, text: string, timeoutMs = 15000): Promise<ArrayBuffer> {
    if (!this.supported) return Promise.reject(new Error("Piper unsupported"));
    const id = this.nextId++;
    const worker = this.ensureWorker();
    const started = performance.now();
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error("Piper synthesis timed out"));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (wav) => {
          window.clearTimeout(timer);
          // Audio seconds from the WAV size: 16-bit mono after a 44-byte header.
          const rate = wav.byteLength >= 28 ? new DataView(wav).getUint32(24, true) : 0;
          const audio = rate ? (wav.byteLength - 44) / 2 / rate : 0;
          debugLog(`piper: ${text.length} chars → ${audio.toFixed(1)}s audio in ${Math.round(performance.now() - started)}ms`);
          resolve(wav);
        },
        reject: (e) => { window.clearTimeout(timer); reject(e); },
      });
      worker.postMessage({ type: "speak", id, voiceId, text } satisfies PiperRequest);
    });
  }
}

export const piper = new PiperClient();
