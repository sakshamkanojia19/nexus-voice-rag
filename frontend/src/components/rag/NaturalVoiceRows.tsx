import { AlertCircle, Check, Download, Loader2, Sparkles } from "lucide-react";
import type { NaturalVoiceOption } from "@/hooks/useSpeech";
import { parsePiperKey, piperLabel, piperVoiceById } from "@/lib/piperVoices";
import { cn } from "@/lib/utils";

/** "Natural · Female" for a "piper:" selection, or null for anything else.
 *  Lets both voice menus label the trigger without knowing about Piper. */
export function naturalSelectionLabel(selected: string | null): string | null {
  const id = parsePiperKey(selected);
  const voice = id ? piperVoiceById(id) : undefined;
  return voice ? piperLabel(voice) : null;
}

/**
 * The on-device natural voices, above the system ones in both voice menus.
 * Each row says what picking it will cost: ready now, downloading (with
 * progress), or a one-time ~60 MB download.
 */
export function NaturalVoiceRows({
  voices,
  selectedVoice,
  onSelect,
}: {
  voices: NaturalVoiceOption[];
  selectedVoice: string | null;
  onSelect: (key: string) => void;
}) {
  if (voices.length === 0) return null;
  return (
    <>
      <div className="flex items-center gap-1.5 px-3 pb-0.5 pt-2 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
        <Sparkles className="size-3 text-primary" />
        Natural · on your device
      </div>
      {voices.map((v) => {
        const active = selectedVoice === v.key;
        const status =
          v.state === "ready" ? (
            <span className="text-[10px] text-success">Ready</span>
          ) : v.state === "downloading" ? (
            <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
              <Loader2 className="size-3 animate-spin" />
              {Math.round(v.progress * 100)}%
            </span>
          ) : v.state === "failed" ? (
            <span className="inline-flex items-center gap-1 text-[10px] text-destructive" title="Couldn't load; the system voice is used instead">
              <AlertCircle className="size-3" />
              Unavailable
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground" title="Downloads once, then works offline">
              <Download className="size-3" />
              ~60 MB
            </span>
          );
        return (
          <button
            key={v.key}
            type="button"
            onClick={() => onSelect(v.key)}
            className={cn(
              "flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition-colors hover:bg-primary/10",
              active ? "text-primary" : "text-foreground/90",
            )}
          >
            <span className="flex size-4 shrink-0 items-center justify-center">
              {active ? <Check className="size-3.5 text-primary" /> : null}
            </span>
            <span className="min-w-0 flex-1 truncate">{v.label}</span>
            {status}
          </button>
        );
      })}
      <div className="px-3 pb-0.5 pt-2 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
        System voices
      </div>
    </>
  );
}
