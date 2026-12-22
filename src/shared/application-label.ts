import { memoize } from "./memoize";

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
