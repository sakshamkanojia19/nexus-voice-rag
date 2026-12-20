/** Which on-device Piper voice reads a reply, and when the system voice does
 *  instead. Pure, so it is tested in Node (piperVoices.test.mjs).
 *
 *  Piper runs in the user's browser (lib/piper.worker.ts). Its voices are
 *  ~60 MB each, downloaded once from Hugging Face's CDN and cached in the
 *  browser, so they cost the backend nothing. A language without a Piper voice
 *  here, Hindi and the other Indian languages among them, keeps the system
 *  voice, as does any chunk while its voice is still downloading. */

export const PIPER_PREFIX = "piper:";

export interface PiperVoice {
  /** The voice id the Piper library and its Hugging Face mirror use. */
  id: string;
  /** Two-letter language this voice speaks. */
  lang: string;
  gender: "female" | "male";
}

/** One natural voice per supported language, two for English. Medium quality:
 *  the size/latency sweet spot on a CPU, which is where they run without
 *  WebGPU. Order matters: the first voice of a language is its default. */
export const PIPER_VOICES: PiperVoice[] = [
  { id: "en_US-hfc_female-medium", lang: "en", gender: "female" },
  { id: "en_US-hfc_male-medium", lang: "en", gender: "male" },
  { id: "es_ES-davefx-medium", lang: "es", gender: "male" },
  { id: "fr_FR-siwis-medium", lang: "fr", gender: "female" },
  { id: "de_DE-thorsten-medium", lang: "de", gender: "male" },
  { id: "ar_JO-kareem-medium", lang: "ar", gender: "male" },
  { id: "zh_CN-huayan-medium", lang: "zh", gender: "female" },
];

const LANGUAGE_NAMES: Record<string, string> = {
  en: "English", es: "Spanish", fr: "French", de: "German", ar: "Arabic", zh: "Chinese",
};

const short = (lang: string) => lang.toLowerCase().slice(0, 2);

export function piperKey(id: string): string {
  return PIPER_PREFIX + id;
}

/** The voice id in a "piper:" selection, or null for a system voice / Auto. */
export function parsePiperKey(selected: string | null | undefined): string | null {
  return selected && selected.startsWith(PIPER_PREFIX) ? selected.slice(PIPER_PREFIX.length) : null;
}

export function piperVoicesFor(lang: string): PiperVoice[] {
  return PIPER_VOICES.filter((v) => v.lang === short(lang));
}

export function piperVoiceById(id: string): PiperVoice | undefined {
  return PIPER_VOICES.find((v) => v.id === id);
}

/** "Natural · Female". The language is added when it isn't obvious from context. */
export function piperLabel(voice: PiperVoice, withLanguage = false): string {
  const g = voice.gender === "female" ? "Female" : "Male";
  return withLanguage ? `Natural ${LANGUAGE_NAMES[voice.lang] ?? voice.lang} · ${g}` : `Natural · ${g}`;
}

/**
 * The Piper voice that should read `textLang` given the user's selection, or
 * null when the system voice should.
 *
 * - A system voice picked by name always wins: the user chose it.
 * - Auto, or a natural voice, means natural where possible: the chosen one if
 *   it speaks this text's language, else that language's default.
 * - Only a voice that is already loaded qualifies. Waiting for a 60 MB
 *   download before answering would be worse than a system voice for a turn.
 */
export function choosePiperVoice(args: {
  selected: string | null;
  textLang: string;
  ready: ReadonlySet<string>;
  supported: boolean;
}): string | null {
  const { selected, textLang, ready, supported } = args;
  if (!supported) return null;
  if (selected && !selected.startsWith(PIPER_PREFIX)) return null;
  const chosen = parsePiperKey(selected);
  const chosenVoice = chosen ? piperVoiceById(chosen) : undefined;
  const voice = chosenVoice && chosenVoice.lang === short(textLang)
    ? chosenVoice
    : piperVoicesFor(textLang)[0];
  return voice && ready.has(voice.id) ? voice.id : null;
}

/** The voice to download ahead of a call, so it's ready by the first reply. */
export function voiceToPreload(selected: string | null, lang: string): string | null {
  if (selected && !selected.startsWith(PIPER_PREFIX)) return null;
  const chosen = parsePiperKey(selected);
  const chosenVoice = chosen ? piperVoiceById(chosen) : undefined;
  if (chosenVoice && chosenVoice.lang === short(lang)) return chosenVoice.id;
  return piperVoicesFor(lang)[0]?.id ?? null;
}

/**
 * Loudness of a Piper WAV at ~50 frames a second, 0..1, for the voice orb.
 * Piper writes 16-bit mono PCM after a 44-byte header. Measured from the
 * actual audio, so the orb moves with the voice rather than a guessed rhythm.
 */
export function wavEnvelope(buf: ArrayBuffer, framesPerSecond = 50): { envelope: Float32Array; sampleRate: number } {
  const view = new DataView(buf);
  if (buf.byteLength < 44) return { envelope: new Float32Array(0), sampleRate: 22050 };
  const sampleRate = view.getUint32(24, true) || 22050;
  const samples = Math.floor((buf.byteLength - 44) / 2);
  const hop = Math.max(1, Math.floor(sampleRate / framesPerSecond));
  const frames = Math.ceil(samples / hop);
  const envelope = new Float32Array(frames);
  let peak = 0;
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    const start = f * hop;
    const end = Math.min(samples, start + hop);
    for (let i = start; i < end; i++) {
      const s = view.getInt16(44 + i * 2, true) / 32768;
      sum += s * s;
    }
    const rms = Math.sqrt(sum / Math.max(1, end - start));
    envelope[f] = rms;
    if (rms > peak) peak = rms;
  }
  // Normalised per clip: a quiet voice should still move the orb fully.
  if (peak > 0) for (let f = 0; f < frames; f++) envelope[f] = Math.min(1, envelope[f] / peak);
  return { envelope, sampleRate };
}
