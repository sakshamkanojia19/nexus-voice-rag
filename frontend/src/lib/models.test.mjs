// The model picker's names and groups. A retired or unnamed model must never
// look like a current one, and a saved pick the key can't use must fall back
// to Auto instead of being sent.
import {
  groupModels, loadModelChoice, modelLabel, optionsFromIds, retireLabel, saveModelChoice,
} from "./models.ts";

let failed = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? `  -> ${detail}` : ""}`);
  if (!ok) failed++;
}

// ── Labels ──────────────────────────────────────────────────────────────────
const labels = {
  "gpt-6.1-terra": "GPT-6.1 Terra",
  "gpt-6-luna": "GPT-6 Luna",
  "gpt-6.3-astra": "GPT-6.3 Astra",
  "gpt-5.4-mini": "GPT-5.4 Mini",
  "gpt-4o": "GPT-4o",
  "o4-mini": "o4 Mini",
  "openai/gpt-oss-120b": "GPT-OSS 120B",
  "grok-4.20-0309-non-reasoning": "Grok 4.20 Non-reasoning",
  "grok-4.7": "Grok 4.7",
};
for (const [id, want] of Object.entries(labels)) {
  check(`label ${id}`, modelLabel(id) === want, modelLabel(id));
}

const now = new Date("2026-12-20T00:00:00Z");
check("retire date next year shows the year", retireLabel("2027-01-14", now) === "Jan 14, 2027", retireLabel("2027-01-14", now));
check("retire date this year omits it", retireLabel("2026-12-31", now) === "Dec 31", retireLabel("2026-12-31", now));

// ── Groups ──────────────────────────────────────────────────────────────────
const opts = [
  { id: "gpt-6.3-astra", tier: "capable", reasoning: true, retires: null },
  { id: "gpt-6.2-sol", tier: "capable", reasoning: true, retires: null },
  { id: "gpt-6.1-terra", tier: "balanced", reasoning: true, retires: null },
  { id: "gpt-6-luna", tier: "fast", reasoning: true, retires: null },
  { id: "gpt-4o", tier: "capable", reasoning: false, retires: "2027-01-14" },
];
const groups = groupModels(opts);
check("groups in order fast, balanced, capable, retiring",
  groups.map((g) => g.key).join() === "fast,balanced,capable,retiring", groups.map((g) => g.key).join());
check("a retiring model is only under Retiring soon",
  !groups.find((g) => g.key === "capable").options.some((o) => o.id === "gpt-4o"));
check("server order kept inside a group",
  groups.find((g) => g.key === "capable").options.map((o) => o.id).join() === "gpt-6.3-astra,gpt-6.2-sol");

const searched = groupModels(opts, "terra");
check("search narrows to matches", searched.length === 1 && searched[0].options[0].id === "gpt-6.1-terra");
check("search matches the display name too", groupModels(opts, "6.1 Terra").length === 1);
check("search with no match is empty", groupModels(opts, "claude").length === 0);

const legacy = optionsFromIds(["gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol"]);
check("ids-only fallback still tiers", legacy.map((o) => o.tier).join() === "fast,balanced,capable");

// ── Saved choice ────────────────────────────────────────────────────────────
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
saveModelChoice("openai", "gpt-6.2-sol");
check("saved pick comes back", loadModelChoice("openai", ["gpt-6.2-sol", "gpt-6-luna"]) === "gpt-6.2-sol");
check("saved pick the key can't use falls back to Auto", loadModelChoice("openai", ["gpt-6-luna"]) === null);
check("picks are per provider", loadModelChoice("groq", ["gpt-6.2-sol"]) === null);
saveModelChoice("openai", null);
check("choosing Auto forgets the pick", loadModelChoice("openai", ["gpt-6.2-sol"]) === null);

console.log(`\n${failed === 0 ? "all model picker checks passed" : failed + " failed"}`);
process.exit(failed ? 1 : 0);
