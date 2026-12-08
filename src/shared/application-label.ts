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
};

export function normalizeApplicationLabel(name: string): string {
   const trimmed = name.trim();
   if (/^(?:screen|display|monitor)\s*\d+$/i.test(trimmed) || /^desktop$/i.test(trimmed)) return "Desktop";
   const tail = trimmed.split(/\s+[─–—-]\s+/).at(-1) ?? trimmed;
   const key = tail.toLowerCase();
   return Object.hasOwn(known, key) ? known[key]! : trimmed;
}

/** Whether a capture source names an app or game, rather than a screen or a missing label. */
export function isGameLabel(name: string): boolean {
   const label = normalizeApplicationLabel(name).toLowerCase();
   return !!label && !["desktop", "screen", "entire screen", "unknown", "no game", "auto", "application"].includes(label);
}
