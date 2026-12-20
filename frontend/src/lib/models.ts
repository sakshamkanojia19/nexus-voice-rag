/** The model picker's data: display names, grouping, search, and the saved
 *  choice. Pure, so it is tested without a DOM (models.test.mjs). */

export type ModelTier = "fast" | "balanced" | "capable";

export interface ModelOption {
  id: string;
  tier: ModelTier;
  /** Thinks before answering (o-series, GPT-5/6, gpt-oss, most Grok). */
  reasoning: boolean;
  /** ISO date the provider shuts it down, when one is published. */
  retires: string | null;
}

export interface ModelGroup {
  key: ModelTier | "retiring";
  title: string;
  blurb: string;
  options: ModelOption[];
}

const GROUPS: Omit<ModelGroup, "options">[] = [
  { key: "fast", title: "Fast", blurb: "Quickest replies, lowest cost" },
  { key: "balanced", title: "Balanced", blurb: "Good answers, still quick" },
  { key: "capable", title: "Most capable", blurb: "Best for hard questions" },
  { key: "retiring", title: "Retiring soon", blurb: "Being shut down by the provider" },
];

export const PROVIDER_NAMES: Record<string, string> = { openai: "OpenAI", xai: "Grok", groq: "Groq" };

const cap = (w: string) => (w ? w[0].toUpperCase() + w.slice(1) : w);

/** `gpt-6.1-terra` → "GPT-6.1 Terra", `openai/gpt-oss-120b` → "GPT-OSS 120B",
 *  `grok-4.20-0309-non-reasoning` → "Grok 4.20 Non-reasoning". The raw id is
 *  still what gets sent: the server's allowlist matches on it. */
export function modelLabel(id: string): string {
  const bare = id.slice(id.lastIndexOf("/") + 1).replace(/non-reasoning/i, "non_reasoning");
  const parts = bare.split("-").filter((p) => !/^\d{4}$/.test(p)); // release tags like 0309
  const head = parts.shift() ?? bare;
  let name: string;
  if (head.toLowerCase() === "gpt") {
    const next = parts.shift() ?? "";
    name = next.toLowerCase() === "oss" ? "GPT-OSS" : `GPT-${next}`;
  } else if (/^o\d/i.test(head)) {
    name = head.toLowerCase();
  } else {
    name = cap(head);
  }
  const rest = parts.map((p) => {
    if (/^\d+(\.\d+)?b$/i.test(p)) return p.toUpperCase();
    if (p === "non_reasoning") return "Non-reasoning";
    return /^\d/.test(p) ? p : cap(p);
  });
  return [name, ...rest].join(" ").trim();
}

/** "2027-01-14" → "Jan 14". Year shown only when it isn't this one. */
export function retireLabel(iso: string, now: Date = new Date()): string {
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  const opts: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", timeZone: "UTC" };
  if (d.getUTCFullYear() !== now.getUTCFullYear()) opts.year = "numeric";
  return d.toLocaleDateString("en-US", opts);
}

/** Options grouped for the menu, filtered by a search query. Server order
 *  (newest first) is kept inside each group; empty groups are dropped. */
export function groupModels(options: ModelOption[], query = ""): ModelGroup[] {
  const q = query.trim().toLowerCase();
  const hit = (o: ModelOption) =>
    !q || o.id.toLowerCase().includes(q) || modelLabel(o.id).toLowerCase().includes(q);
  return GROUPS.map((g) => ({
    ...g,
    options: options.filter(
      (o) => hit(o) && (g.key === "retiring" ? o.retires !== null : o.retires === null && o.tier === g.key),
    ),
  })).filter((g) => g.options.length > 0);
}

/** For a server too old to send `options`: ids alone, tier guessed by name. */
export function optionsFromIds(ids: string[]): ModelOption[] {
  return ids.map((id) => ({
    id,
    tier: /nano|luna|20b|non-reasoning/i.test(id) ? "fast" : /mini|terra/i.test(id) ? "balanced" : "capable",
    reasoning: /^(o\d|gpt-[56])|gpt-oss/i.test(id),
    retires: null,
  }));
}

// ── The saved choice ────────────────────────────────────────────────────────
// Per provider: a pick from your OpenAI key's list means nothing to a Groq key.
const STORAGE_PREFIX = "nexus_model:";

export function loadModelChoice(provider: string | null | undefined, available: string[]): string | null {
  if (!provider || typeof localStorage === "undefined") return null;
  try {
    const saved = localStorage.getItem(STORAGE_PREFIX + provider);
    // A saved model the key can no longer use (retired, or a different key)
    // falls back to Auto rather than sending an id the server will ignore.
    return saved && available.includes(saved) ? saved : null;
  } catch {
    return null;
  }
}

export function saveModelChoice(provider: string | null | undefined, model: string | null): void {
  if (!provider || typeof localStorage === "undefined") return;
  try {
    if (model) localStorage.setItem(STORAGE_PREFIX + provider, model);
    else localStorage.removeItem(STORAGE_PREFIX + provider);
  } catch {/* private mode / quota: the choice just isn't remembered */}
}
