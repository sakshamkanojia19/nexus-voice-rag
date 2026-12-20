import { useEffect, useMemo, useRef, useState } from "react";
import { Brain, CalendarClock, Check, ChevronDown, Gauge, Search, Sparkles, Zap } from "lucide-react";
import type { ModelList, SearchMode } from "@/lib/api";
import { groupModels, modelLabel, PROVIDER_NAMES, retireLabel, type ModelGroup } from "@/lib/models";
import { cn } from "@/lib/utils";

interface ModelMenuProps {
  list: ModelList | null;
  /** null = Auto: the server's model for the current search mode. */
  value: string | null;
  onChange: (model: string | null) => void;
  mode: SearchMode;
  thinking?: boolean;
  disabled?: boolean;
  disabledHint?: string;
  /** Icon-only trigger, for the docked composer where width is tight. */
  compact?: boolean;
}

const GROUP_ICON: Record<ModelGroup["key"], typeof Zap> = {
  fast: Zap,
  balanced: Gauge,
  capable: Brain,
  retiring: CalendarClock,
};

const MODE_NAME: Record<SearchMode, string> = { instant: "Instant", web: "Web search", deep: "Deep research" };

/** Search appears once scrolling would otherwise be the only way to find one. */
const SEARCH_THRESHOLD = 7;

export function ModelMenu({
  list, value, onChange, mode, thinking, disabled, disabledHint, compact,
}: ModelMenuProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const options = list?.options ?? [];
  const groups = useMemo(() => groupModels(options, query), [options, query]);
  // Auto first, then every visible model in menu order: what the arrow keys walk.
  const flat = useMemo<(string | null)[]>(
    () => [...(query ? [] : [null]), ...groups.flatMap((g) => g.options.map((o) => o.id))],
    [groups, query],
  );
  const autoModel = list?.auto?.[mode] ?? list?.default;
  const showSearch = options.length >= SEARCH_THRESHOLD;
  const provider = list?.provider ? PROVIDER_NAMES[list.provider] ?? list.provider : null;

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    // Start on the current choice, so Enter right away keeps it.
    setActive(Math.max(0, flat.indexOf(value)));
    (showSearch ? searchRef.current : listRef.current)?.focus();
    return () => document.removeEventListener("mousedown", onDoc);
    // Only on opening: `flat` changes as the user types, and that resets below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => setActive(0), [query]);

  useEffect(() => {
    if (!open) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-index="${active}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  // Nothing to choose between: don't render a control that can't do anything.
  if (options.length === 0) return null;

  const close = () => {
    setOpen(false);
    setQuery("");
  };
  const pick = (id: string | null) => {
    onChange(id);
    close();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => Math.min(flat.length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => Math.max(0, i - 1));
    } else if (e.key === "Home" && !showSearch) {
      e.preventDefault();
      setActive(0);
    } else if (e.key === "End" && !showSearch) {
      e.preventDefault();
      setActive(flat.length - 1);
    } else if (e.key === "Enter" && flat.length > 0) {
      e.preventDefault();
      pick(flat[active] ?? null);
    }
  };

  const triggerLabel = value ? modelLabel(value) : "Auto";
  const triggerTitle = disabled
    ? disabledHint
    : value
      ? `Answering with ${modelLabel(value)}. Click to change.`
      : `Auto: ${autoModel ? modelLabel(autoModel) : "the server's choice"} for ${MODE_NAME[mode]}${thinking ? ", with Thinking" : ""}`;
  // Every model on a GPT-6 key reasons, and a badge on every row says nothing.
  const mixedReasoning = options.some((o) => o.reasoning) && options.some((o) => !o.reasoning);
  let index = query ? 0 : 1;

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        disabled={disabled}
        onClick={() => (open ? close() : setOpen(true))}
        title={triggerTitle}
        aria-label={`Model: ${triggerLabel}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={cn(
          "inline-flex h-8 items-center gap-1.5 rounded-full border px-2.5 text-xs transition-colors disabled:opacity-50",
          value
            ? "border-primary/40 bg-primary/10 text-foreground"
            : "border-border bg-card text-muted-foreground hover:border-primary/40 hover:text-foreground",
          open && "border-primary/60 text-foreground",
        )}
      >
        <Sparkles className={cn("size-3.5 shrink-0", value && "text-primary")} />
        {/* On a phone the label is the widest thing in the row and the icon
            already identifies the control; the name still shows in the menu. */}
        <span className={cn("max-w-[112px] truncate font-medium", compact ? "hidden md:inline" : "hidden sm:inline")}>
          {triggerLabel}
        </span>
        <ChevronDown className={cn("size-3 shrink-0 transition-transform", open && "rotate-180")} />
      </button>

      {open ? (
        <div
          className="surface absolute bottom-full right-0 z-50 mb-2 flex max-h-[min(26rem,70vh)] w-[19rem] flex-col overflow-hidden rounded-xl border border-border shadow-soft"
          onKeyDown={onKeyDown}
        >
          <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-2">
            <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Model</span>
            {provider ? (
              <span
                className="truncate text-[10px] text-muted-foreground"
                title={
                  list?.source === "live"
                    ? `Every chat model your ${provider} key can use right now`
                    : "The server's fallback list. Sign in and add your API key to see every model your key can use."
                }
              >
                {list?.source === "live" ? (
                  <>
                    <span className="mr-1 inline-block size-1.5 rounded-full bg-emerald-500 align-middle" />
                    {options.length} on your {provider} key
                  </>
                ) : (
                  `${provider} · default list`
                )}
              </span>
            ) : null}
          </div>

          {showSearch ? (
            <div className="flex items-center gap-2 border-b border-border/60 px-3">
              <Search className="size-3.5 shrink-0 text-muted-foreground" />
              <input
                ref={searchRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search models"
                aria-label="Search models"
                className="h-9 w-full bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
              />
            </div>
          ) : null}

          <div
            ref={listRef}
            role="listbox"
            aria-label="Models"
            tabIndex={-1}
            className="min-h-0 flex-1 overflow-y-auto py-1 outline-none"
          >
            {!query ? (
              <ModelRow
                index={0}
                active={active === 0}
                selected={value === null}
                onHover={setActive}
                onClick={() => pick(null)}
                label="Auto"
                detail={
                  autoModel
                    ? `${modelLabel(autoModel)} for ${MODE_NAME[mode]}${thinking ? " · Thinking may switch" : ""}`
                    : "Matches the search mode"
                }
              />
            ) : null}

            {groups.map((g) => {
              const Icon = GROUP_ICON[g.key];
              return (
                <div key={g.key} role="group" aria-label={g.title} className="pt-1">
                  <div className="flex items-center gap-1.5 px-3 pb-0.5 pt-1.5">
                    <Icon className={cn("size-3", g.key === "retiring" ? "text-amber-500" : "text-muted-foreground")} />
                    <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                      {g.title}
                    </span>
                    <span className="ml-auto truncate text-[10px] text-muted-foreground/70">{g.blurb}</span>
                  </div>
                  {g.options.map((o) => {
                    const i = index++;
                    return (
                      <ModelRow
                        key={o.id}
                        index={i}
                        active={active === i}
                        selected={value === o.id}
                        onHover={setActive}
                        onClick={() => pick(o.id)}
                        label={modelLabel(o.id)}
                        title={o.id}
                        badge={
                          o.retires ? (
                            <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-600 dark:text-amber-400">
                              Retires {retireLabel(o.retires)}
                            </span>
                          ) : mixedReasoning && o.reasoning ? (
                            <span title="Thinks before answering" className="shrink-0 text-muted-foreground">
                              <Brain className="size-3" />
                            </span>
                          ) : value === null && o.id === autoModel ? (
                            <span className="shrink-0 text-[10px] text-muted-foreground">Auto</span>
                          ) : null
                        }
                      />
                    );
                  })}
                </div>
              );
            })}

            {flat.length === 0 ? (
              <p className="px-3 py-4 text-center text-xs text-muted-foreground">
                No model matches “{query}”.
              </p>
            ) : null}
          </div>

          {list?.source !== "live" ? (
            <p className="border-t border-border/60 px-3 py-2 text-[10px] leading-snug text-muted-foreground">
              Add your API key to see every model it can use.
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ModelRow({
  index, label, detail, title, badge, active, selected, onHover, onClick,
}: {
  index: number;
  label: string;
  detail?: string;
  title?: string;
  badge?: React.ReactNode;
  active: boolean;
  selected: boolean;
  onHover: (i: number) => void;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      data-index={index}
      title={title}
      tabIndex={-1}
      onMouseMove={() => onHover(index)}
      onClick={onClick}
      className={cn(
        "flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors",
        active && "bg-primary/10",
        selected ? "text-primary" : "text-foreground/90",
      )}
    >
      <span className="flex size-4 shrink-0 items-center justify-center">
        {selected ? <Check className="size-3.5 text-primary" /> : null}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium">{label}</span>
        {detail ? <span className="block truncate text-[10px] text-muted-foreground">{detail}</span> : null}
      </span>
      {badge}
    </button>
  );
}
