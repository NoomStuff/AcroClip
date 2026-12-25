import { existsSync } from "node:fs";
import { extname, join } from "node:path";
import type { Preferences } from "../shared/types";
import { previewFilename, safeFileStem } from "../shared/filename";

export function recordingDestination(
   preferences: Preferences,
   source: string,
   now = new Date(),
   pendingPaths: readonly string[] = [],
   applicationFolder = safeFileStem(source)
): string {
   const folder = preferences.folderLayout === "application" ? join(preferences.collection, applicationFolder) : preferences.collection;
   const filename = previewFilename(preferences, source, now);
   const pathKey = (path: string) => (process.platform === "linux" ? path : path.normalize("NFC").toLowerCase());
   const pendingNames = new Set(pendingPaths.map(pathKey));
   const extension = extname(filename);
   for (let number = 1; number <= 10000; number++) {
      const candidate = join(folder, number === 1 ? filename : `${filename.slice(0, -extension.length)} (${number})${extension}`);
      if (!existsSync(candidate) && !existsSync(savingPath(candidate)) && !pendingNames.has(pathKey(candidate))) return candidate;
   }
   throw new Error("Too many clips have this file name. Add date and time to your naming pattern.");
}
/** What the recorder calls a clip until it's whole. The muxer picks its container from the last extension. */
export const savingPath = (path: string): string => `${path}.saving${extname(path)}`;
export const finishedPath = (path: string): string => path.replace(/\.saving\.[^.]+$/, "");
export function samePath(a: string, b: string): boolean {
   return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}
export function isValidShortcut(value: string): boolean {
   const parts = value.split("+");
   const key = parts.pop() ?? "";
   const modifiers = new Set(["Command", "Cmd", "Control", "Ctrl", "CommandOrControl", "CmdOrCtrl", "Alt", "Option", "AltGr", "Shift", "Super", "Meta"]);
   if (parts.some((part) => !modifiers.has(part)) || new Set(parts).size !== parts.length) return false;
   return (
      /^[A-Z0-9]$/i.test(key) ||
      /^F(?:[1-9]|1\d|2[0-4])$/.test(key) ||
      /^num(?:\d|dec|add|sub|mult|div)$/.test(key) ||
      new Set([
         "Plus",
         "Space",
         "Tab",
         "Capslock",
         "Numlock",
         "Scrolllock",
         "Backspace",
         "Delete",
         "Insert",
         "Return",
         "Enter",
         "Up",
         "Down",
         "Left",
         "Right",
         "Home",
         "End",
         "PageUp",
         "PageDown",
         "Escape",
         "Esc",
         "VolumeUp",
         "VolumeDown",
         "VolumeMute",
         "MediaNextTrack",
         "MediaPreviousTrack",
         "MediaStop",
         "MediaPlayPause",
         "PrintScreen",
         "-",
         "=",
         "[",
         "]",
         "\\",
         ";",
         "'",
         ",",
         ".",
         "/",
         "`",
      ]).has(key)
   );
}
export function recordingSourceLabel(preferences: Preferences, sources: Array<{ id: string; name: string; picker?: string }>): string {
   const source = sources.find((item) => item.id === preferences.sourceId);
   // The desktop picker shares no name, only the actions its row offers.
   const saved = source?.picker ? (preferences.sourceKind === "app" ? "Shared window" : "Screen") : source?.name;
   if (saved) return saved;
   if (preferences.sourceKind === "screen") return "Screen";
   // The app's window changes when it restarts. Its name doesn't.
   return (preferences.sourceKind === "app" && preferences.sourceApplicationId && preferences.sourceApplicationName) || "Application";
}
