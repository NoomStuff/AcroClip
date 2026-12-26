import type { Preferences } from "./types";
export const shortcutRegistry = [
   { id: "saveClip", label: "Save clip", scope: "global", page: "all", binding: "" },
   { id: "copyLastClip", label: "Copy last clip", scope: "global", page: "all", binding: "" },
   { id: "toggleRecording", label: "Start / stop capture", scope: "global", page: "all", binding: "CommandOrControl+Alt+Shift+C" },
   { id: "startRecording", label: "Start capture", scope: "global", page: "all", binding: "" },
   { id: "stopRecording", label: "Stop capture", scope: "global", page: "all", binding: "" },
   { id: "recording", label: "Capture page", scope: "local", page: "all", binding: "CommandOrControl+1" },
   { id: "library", label: "Library page", scope: "local", page: "all", binding: "CommandOrControl+2" },
   { id: "viewer", label: "Player page", scope: "local", page: "all", binding: "CommandOrControl+3" },
   { id: "stats", label: "Stats page", scope: "local", page: "all", binding: "" },
   { id: "settings", label: "Settings page", scope: "local", page: "all", binding: "CommandOrControl+," },
   { id: "shortcutHelp", label: "Show shortcuts", scope: "local", page: "all", binding: "CommandOrControl+/" },
   { id: "search", label: "Search clips", scope: "local", page: "library", binding: "CommandOrControl+F" },
   { id: "searchSettings", label: "Search settings", scope: "local", page: "settings", binding: "CommandOrControl+F" },
   { id: "newCategory", label: "New tag", scope: "local", page: "library", binding: "CommandOrControl+N" },
   { id: "newFolder", label: "New folder", scope: "local", page: "library", binding: "CommandOrControl+Shift+N" },
   { id: "openClip", label: "Open first matching clip", scope: "local", page: "library", binding: "CommandOrControl+Enter" },
   { id: "copyClipFile", label: "Copy file", scope: "local", page: "library", binding: "CommandOrControl+C" },
   { id: "playPause", label: "Play / pause", scope: "local", page: "viewer", binding: "Space" },
   { id: "seekBack", label: "Seek back 5 seconds", scope: "local", page: "viewer", binding: "Left" },
   { id: "seekForward", label: "Seek forward 5 seconds", scope: "local", page: "viewer", binding: "Right" },
   { id: "killStreak", label: "Jump to kills (Rainbow Six Siege)", scope: "local", page: "viewer", binding: "K" },
   { id: "frameBack", label: "Previous frame", scope: "local", page: "viewer", binding: "," },
   { id: "frameForward", label: "Next frame", scope: "local", page: "viewer", binding: "." },
   { id: "renameClip", label: "Rename clip", scope: "local", page: "viewer", binding: "F2" },
   { id: "previousClip", label: "Previous clip", scope: "local", page: "viewer", binding: "PageUp" },
   { id: "nextClip", label: "Next clip", scope: "local", page: "viewer", binding: "PageDown" },
   { id: "trimLeft", label: "Trim left", scope: "local", page: "viewer", binding: "A" },
   { id: "trimRight", label: "Trim right", scope: "local", page: "viewer", binding: "D" },
   { id: "volumeUp", label: "Volume up", scope: "local", page: "viewer", binding: "Up" },
   { id: "volumeDown", label: "Volume down", scope: "local", page: "viewer", binding: "Down" },
   { id: "mutePlayback", label: "Mute playback", scope: "local", page: "viewer", binding: "M" },
   { id: "fullscreen", label: "Fullscreen playback", scope: "local", page: "viewer", binding: "F" },
   { id: "createShareable", label: "Create shareable", scope: "local", page: "viewer", binding: "CommandOrControl+E" },
   { id: "deleteClip", label: "Delete clip", scope: "local", page: "viewer", binding: "Delete" },
   { id: "showFile", label: "Show clip file", scope: "local", page: "viewer", binding: "CommandOrControl+Shift+O" },
   { id: "copyFile", label: "Copy file", scope: "local", page: "viewer", binding: "CommandOrControl+C" },
] as const;
export type ShortcutAction = (typeof shortcutRegistry)[number]["id"];
export type ShortcutBindings = Partial<Record<ShortcutAction, string>>;
export function bindingFor(preferences: Pick<Preferences, "shortcut" | "shortcuts">, id: ShortcutAction): string {
   if (id === "saveClip") return preferences.shortcut;
   const explicit = preferences.shortcuts[id];
   if (explicit !== undefined) return explicit;
   return shortcutRegistry.find((item) => item.id === id)!.binding;
}
export function normalizeBinding(value: string, mac: boolean): string {
   return value
      .toLowerCase()
      .replace(/commandorcontrol|cmdorctrl/g, mac ? "command" : "control")
      .replace(/cmd|meta/g, "command")
      .replace(/ctrl/g, "control")
      .replace(/arrow/g, "")
      .replace(/return/g, "enter")
      .replace(/option/g, "alt")
      .split("+")
      .sort()
      .join("+");
}
type ShortcutDefinition = (typeof shortcutRegistry)[number];
type Bindings = Pick<Preferences, "shortcut" | "shortcuts"> & Partial<Pick<Preferences, "extraClips">>;
interface Bound {
   label: string;
   key: string;
   page: ShortcutDefinition["page"];
}
export function clipLengthLabel(seconds: number): string {
   return `Save the last ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
function boundKeys(preferences: Bindings): { actions: Bound[]; extras: Bound[] } {
   return {
      actions: shortcutRegistry.map((item) => ({ label: item.label, key: bindingFor(preferences, item.id), page: item.page })),
      extras: (preferences.extraClips ?? []).map((length) => ({ label: clipLengthLabel(length.seconds), key: length.shortcut, page: "all" })),
   };
}
function clashes(a: Bound, b: Bound, mac: boolean): boolean {
   return !!a.key && normalizeBinding(a.key, mac) === normalizeBinding(b.key, mac) && (a.page === "all" || b.page === "all" || a.page === b.page);
}
export function shortcutConflict(preferences: Bindings, mac: boolean): string | null {
   const { actions, extras } = boundKeys(preferences);
   const all = [...actions, ...extras];
   for (let i = 0; i < all.length; i++)
      for (let j = i + 1; j < all.length; j++) {
         const a = all[i]!,
            b = all[j]!;
         if (clashes(a, b, mac)) return `${a.label} and ${b.label} use the same shortcut.`;
      }
   return null;
}
/** An update can add an action whose default key is already taken. The chosen shortcut keeps it, so settings stay valid. */
export function releaseTakenDefaults<T extends Bindings>(preferences: T, mac: boolean): T {
   const { actions, extras } = boundKeys(preferences);
   const isDefault = shortcutRegistry.map((item) => item.id !== "saveClip" && preferences.shortcuts[item.id] === undefined);
   const chosen = [...actions.filter((_, index) => !isDefault[index]), ...extras];
   const taken = shortcutRegistry.filter((_, index) => isDefault[index] && chosen.some((other) => clashes(actions[index]!, other, mac)));
   if (!taken.length) return preferences;
   return { ...preferences, shortcuts: { ...preferences.shortcuts, ...Object.fromEntries(taken.map((item) => [item.id, ""])) } };
}
export function shortcutClashes(preferences: Bindings, id: ShortcutAction, mac: boolean): string[] {
   const { actions, extras } = boundKeys(preferences);
   const index = shortcutRegistry.findIndex((entry) => entry.id === id);
   const item = actions[index]!;
   return [...actions.filter((_, other) => other !== index), ...extras].filter((other) => clashes(item, other, mac)).map((other) => other.label);
}
export function extraClipClashes(preferences: Bindings, index: number, mac: boolean): string[] {
   const { actions, extras } = boundKeys(preferences);
   const item = extras[index]!;
   return [...actions, ...extras.filter((_, other) => other !== index)].filter((other) => clashes(item, other, mac)).map((other) => other.label);
}
export type ShortcutModifier = "Control" | "Command" | "Alt" | "Shift";
type BindingEvent = Pick<KeyboardEvent, "code" | "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey"> & { getModifierState?: (key: string) => boolean };
// On Windows, AltGr arrives as AltGraph without the Ctrl and Alt flags, so AltGraph counts as both.
export function eventBinding(event: BindingEvent, held: ReadonlySet<ShortcutModifier> = new Set()): string {
   const altGraph = event.getModifierState?.("AltGraph") ?? false;
   const key = bindingKey(event);
   if (!key) return "";
   return [
      (event.ctrlKey || altGraph || held.has("Control")) && "Control",
      (event.metaKey || held.has("Command")) && "Command",
      (event.altKey || altGraph || held.has("Alt")) && "Alt",
      (event.shiftKey || held.has("Shift")) && "Shift",
      key,
   ]
      .filter(Boolean)
      .join("+");
}
// With Num Lock off, numpad keys act as arrows or Home and End and bind by that key instead.
const numpadKeys: Record<string, string> = {
   Numpad0: "num0",
   Numpad1: "num1",
   Numpad2: "num2",
   Numpad3: "num3",
   Numpad4: "num4",
   Numpad5: "num5",
   Numpad6: "num6",
   Numpad7: "num7",
   Numpad8: "num8",
   Numpad9: "num9",
   NumpadDecimal: "numdec",
   NumpadAdd: "numadd",
   NumpadSubtract: "numsub",
   NumpadMultiply: "nummult",
   NumpadDivide: "numdiv",
};
const acceleratorKeys: Record<string, string> = {
   " ": "Space",
   "+": "Plus",
   AudioVolumeUp: "VolumeUp",
   AudioVolumeDown: "VolumeDown",
   AudioVolumeMute: "VolumeMute",
   MediaTrackNext: "MediaNextTrack",
   MediaTrackPrevious: "MediaPreviousTrack",
   ScrollLock: "Scrolllock",
   NumLock: "Numlock",
   CapsLock: "Capslock",
};
function bindingKey(event: Pick<KeyboardEvent, "code" | "key">): string {
   if (event.code.startsWith("Key")) return event.code.slice(3);
   if (event.code.startsWith("Digit")) return event.code.slice(5);
   // Linux layouts name F13 to F24 after other functions, and the browser can't read all of those.
   if (/^F(?:1[3-9]|2[0-4])$/.test(event.code)) return event.code;
   const numpad = numpadKeys[event.code];
   if (numpad && /^[\d.,+\-*/]$/.test(event.key)) return numpad;
   if (!event.key || ["Unidentified", "Dead", "Process"].includes(event.key)) return "";
   return acceleratorKeys[event.key] ?? event.key.replace("Arrow", "");
}
const keyLabels: Record<string, string> = {
   numdec: "Num .",
   numadd: "Num +",
   numsub: "Num -",
   nummult: "Num *",
   numdiv: "Num /",
   volumeup: "Volume up",
   volumedown: "Volume down",
   volumemute: "Mute",
   medianexttrack: "Next track",
   mediaprevioustrack: "Previous track",
   mediastop: "Media stop",
   mediaplaypause: "Play/Pause",
   scrolllock: "Scroll Lock",
   numlock: "Num Lock",
   capslock: "Caps Lock",
   printscreen: "Print Screen",
   pageup: "Page Up",
   pagedown: "Page Down",
};
export function keyLabel(key: string): string {
   const lower = key.toLowerCase();
   const digit = /^num(\d)$/.exec(lower);
   return digit ? `Num ${digit[1]}` : (keyLabels[lower] ?? key);
}
const standaloneKeys =
   /^(?:F(?:[1-9]|1\d|2[0-4])|num(?:\d|dec|add|sub|mult|div)|Insert|PrintScreen|Scrolllock|Volume(?:Up|Down|Mute)|Media(?:NextTrack|PreviousTrack|Stop|PlayPause))$/i;
// A global shortcut takes its key from every app, so a key that types or moves the caret needs Ctrl, Alt or Win. Shift alone does not count.
export function globalShortcutProblem(value: string): string | null {
   if (!value) return null;
   const parts = value.split("+");
   const key = parts.pop() ?? "";
   if (parts.some((part) => !/^shift$/i.test(part)) || standaloneKeys.test(key)) return null;
   return `${formatBinding(value, false)} alone would block that key in every app. Hold Ctrl or Alt with it, or use F13 to F24.`;
}
const physicalSymbols: Record<string, string> = {
   Slash: "/",
   Backslash: "\\",
   Comma: ",",
   Period: ".",
   Semicolon: ";",
   Quote: "'",
   BracketLeft: "[",
   BracketRight: "]",
   Minus: "-",
   Equal: "=",
   Backquote: "`",
};
// On layouts where / needs Shift, the US / key position still opens Ctrl+/ shortcuts.
export function physicalBinding(event: Pick<KeyboardEvent, "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">): string | null {
   const symbol = physicalSymbols[event.code];
   if (!symbol) return null;
   return [event.ctrlKey && "Control", event.metaKey && "Command", event.altKey && "Alt", event.shiftKey && "Shift", symbol].filter(Boolean).join("+");
}
export function formatBinding(value: string, mac: boolean): string {
   const parts = value.split("+");
   const key = parts.pop() ?? "";
   return [...parts, keyLabel(key)]
      .join("+")
      .replace(/CommandOrControl|CmdOrCtrl/g, mac ? "Cmd" : "Ctrl")
      .replace(/Control/g, "Ctrl")
      .replace(/Command/g, "Cmd")
      .replaceAll("+", " + ");
}
// Ctrl+Alt+Shift start and stop capture on the clip key; a binding the person set, or one that clashes, stays unchanged.
export function withToggleShortcut(preferences: Pick<Preferences, "shortcut" | "shortcuts">, mac: boolean): ShortcutBindings {
   const key = preferences.shortcut.split("+").at(-1);
   if (!key || preferences.shortcuts.toggleRecording !== undefined) return preferences.shortcuts;
   const binding = `CommandOrControl+Alt+Shift+${key}`;
   const shortcuts = { ...preferences.shortcuts, toggleRecording: binding };
   if (binding === bindingFor({ shortcut: "", shortcuts: {} }, "toggleRecording")) return preferences.shortcuts;
   if (shortcutClashes({ shortcut: preferences.shortcut, shortcuts }, "toggleRecording", mac).length) return preferences.shortcuts;
   return shortcuts;
}
