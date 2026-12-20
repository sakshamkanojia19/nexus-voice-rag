// Natural (Piper) voice selection. The rules that matter: a user's pick of a
// system voice is never overridden, a voice still downloading is never waited
// on, and a language Piper can't speak keeps the system voice.
import {
  choosePiperVoice, parsePiperKey, piperKey, piperLabel, piperVoicesFor, voiceToPreload, wavEnvelope,
} from "./piperVoices.ts";

let failed = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? `  -> ${detail}` : ""}`);
  if (!ok) failed++;
}

const EN_F = "en_US-hfc_female-medium";
const EN_M = "en_US-hfc_male-medium";
const ready = new Set([EN_F, EN_M]);
const pick = (selected, textLang, r = ready, supported = true) =>
  choosePiperVoice({ selected, textLang, ready: r, supported });

check("Auto speaks English with the default natural voice", pick(null, "en-US") === EN_F);
check("en-IN and en-GB use it too", pick(null, "en-IN") === EN_F && pick(null, "en-GB") === EN_F);
check("a chosen natural voice is used", pick(piperKey(EN_M), "en-US") === EN_M);
check("a chosen system voice is never overridden",
  pick("Microsoft Zira - English (United States)", "en-US") === null);
check("Hindi has no Piper voice: system voice", pick(null, "hi-IN") === null);
check("a voice still downloading is not waited on", pick(null, "fr-FR") === null);
check("…and is used once it's ready", pick(null, "fr-FR", new Set(["fr_FR-siwis-medium"])) === "fr_FR-siwis-medium");
check("a chosen English voice doesn't read French",
  pick(piperKey(EN_M), "fr", new Set([EN_M, "fr_FR-siwis-medium"])) === "fr_FR-siwis-medium");
check("no Piper support: system voice", pick(null, "en-US", ready, false) === null);

check("preload: Auto in English fetches the default", voiceToPreload(null, "en-US") === EN_F);
check("preload: the chosen natural voice", voiceToPreload(piperKey(EN_M), "en-US") === EN_M);
check("preload: nothing for a chosen system voice", voiceToPreload("Microsoft Zira", "en-US") === null);
check("preload: nothing for Hindi", voiceToPreload(null, "hi-IN") === null);

check("key round-trips", parsePiperKey(piperKey(EN_F)) === EN_F && parsePiperKey("Zira") === null);
check("English has two voices", piperVoicesFor("en-US").length === 2);
check("label", piperLabel(piperVoicesFor("en")[0]) === "Natural · Female");
check("label with language", piperLabel(piperVoicesFor("fr")[0], true) === "Natural French · Female");

// A WAV the way Piper writes it: 44-byte header, 16-bit mono PCM.
function wav(samples, rate = 1000) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  v.setUint32(24, rate, true);
  samples.forEach((s, i) => v.setInt16(44 + i * 2, Math.round(s * 32767), true));
  return buf;
}
const silentThenLoud = [...Array(100).fill(0), ...Array(100).fill(0.5)];
const { envelope } = wavEnvelope(wav(silentThenLoud), 10); // 100-sample frames
check("envelope: silence reads 0", envelope[0] === 0, String(envelope[0]));
check("envelope: loud part reads full scale", Math.abs(envelope[1] - 1) < 1e-6, String(envelope[1]));
check("envelope: truncated file is empty, not a crash", wavEnvelope(new ArrayBuffer(10)).envelope.length === 0);

console.log(`\n${failed === 0 ? "all natural voice checks passed" : failed + " failed"}`);
process.exit(failed ? 1 : 0);
