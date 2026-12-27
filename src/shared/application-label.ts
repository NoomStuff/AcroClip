import { memoize } from "./memoize";
import type { Clip } from "./types";

const known: Record<string, string> = {
   explorer: "Explorer",
   "windows explorer": "Explorer",
   "file explorer": "Explorer",
   "google chrome": "Google Chrome",
   "microsoft edge": "Microsoft Edge",
   firefox: "Firefox",
   "visual studio code": "Visual Studio Code",
   discord: "Discord",
   steam: "Steam",
   "obs studio": "OBS Studio",
   "microsoft teams": "Microsoft Teams",
};

export const normalizeApplicationLabel = memoize((name: string): string => {
   const trimmed = name.trim();
   if (/^(?:screen|display|monitor)\s*\d+$/i.test(trimmed) || /^desktop$/i.test(trimmed)) return "Desktop";
   const tail = trimmed.split(/\s+[─–—|-]\s+/).at(-1) ?? trimmed;
   const key = tail.toLowerCase();
   return Object.hasOwn(known, key) ? known[key]! : trimmed;
});

const placeholders = new Set([
   "",
   "unknown",
   "desktop",
   "screen",
   "entire screen",
   "no game",
   "other",
   "game",
   "application",
   "auto",
   "shared window",
   "built-in screen",
   "source audio",
]);

// Screen captures and unidentified files carry stand-in names that must not read as an app.
export const capturedApplicationName = memoize((source: string | undefined): string | undefined => {
   const label = normalizeApplicationLabel(source ?? "");
   return placeholders.has(label.toLowerCase()) ? undefined : label;
});

export function isGameLabel(name: string): boolean {
   return capturedApplicationName(name) !== undefined;
}

/**
 * The game or app each clip belongs to, by clip id. A game gets another id when it's added by hand, joins the catalog or has a
 * second executable, so clips with the same name share the id most of them have.
 */
export function applicationKeys(clips: readonly Clip[]): Map<string, string> {
   const uses = new Map<string, Map<string, number>>();
   for (const clip of clips) {
      const label = capturedApplicationName(clip.source)?.toLowerCase();
      if (!label) continue;
      const ids = uses.get(label) ?? new Map<string, number>();
      if (clip.applicationId) ids.set(clip.applicationId, (ids.get(clip.applicationId) ?? 0) + 1);
      uses.set(label, ids);
   }
   const byLabel = new Map<string, string>();
   for (const [label, ids] of uses) byLabel.set(label, [...ids].sort(([a, x], [b, y]) => y - x || a.localeCompare(b))[0]?.[0] ?? `label:${label}`);
   const keys = new Map<string, string>();
   for (const clip of clips) {
      const key = byLabel.get(capturedApplicationName(clip.source)?.toLowerCase() ?? "");
      if (key) keys.set(clip.id, key);
   }
   return keys;
}
