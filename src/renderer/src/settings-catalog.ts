import type { LucideIcon } from "lucide-react";
import { Bell, Film, Gamepad2, Keyboard, Settings2, Star, Video } from "lucide-react";
import type { ShortcutAction } from "../../shared/shortcuts";
import { shortcutRegistry } from "../../shared/shortcuts";

export const settingSections = [
   { id: "essentials", label: "Essentials", icon: Star },
   { id: "clips", label: "Clips", icon: Film },
   { id: "recording", label: "Recording", icon: Video },
   { id: "games", label: "Games", icon: Gamepad2 },
   { id: "notifications", label: "Notifications", icon: Bell },
   { id: "shortcuts", label: "Shortcuts", icon: Keyboard },
   { id: "app", label: "App", icon: Settings2 },
] as const satisfies readonly { id: string; label: string; icon: LucideIcon }[];
export type SettingSection = (typeof settingSections)[number]["id"];

interface SettingCopy {
   label: string;
   names?: readonly string[];
   options?: readonly string[];
   detail?: string;
   keywords?: string;
}
export function startWithOSDetail(platform: string): string {
   return platform === "linux" ? "Opens when you sign in. Closing the window quits AcroClip and stops capturing." : settingCopy.startWithOS.detail;
}
export const settingCopy = {
   clip: {
      label: "Save a clip",
      names: ["Clip length", "Clip shortcut"],
      detail: "Works in any app. Saves the footage from right before you press it.",
      keywords: "duration seconds minutes replay buffer hotkey keybind",
   },
   overlap: {
      label: "Overlapping clips",
      options: ["Save normally", "Save what's new", "Extend previous clip"],
      detail: "When a new clip covers part of the last one.",
      keywords: "overlap merge trim duplicate back to back",
   },
   quality: {
      label: "Quality",
      names: ["Preset", "Resolution limit", "Frame rate", "Compression", "Replay memory", "Allow software encoding"],
      options: ["Low", "Standard", "High", "Custom", "720p", "1080p", "1440p", "4K", "Source", "24", "30", "60"],
      detail: "Screens scale to the resolution limit. Lower compression keeps more detail and uses more space.",
      keywords: "fps bitrate ram encoder cpu gpu",
   },
   qualityPreset: { label: "Quality", names: ["Preset"], options: ["Low", "Standard", "High", "Custom"] },
   sources: {
      label: "Capture page",
      detail: "Choose what to capture and set up your audio.",
      keywords: "source screen monitor window application game audio microphone mic desktop volume mixer filter noise",
   },
   systemPicker: {
      label: "Use the desktop's screen picker",
      detail: "Pick what to share in your desktop's dialog instead of AcroClip's list. Try this if captures come out black or glitchy.",
      keywords: "wayland portal pipewire share region workspace linux black screen nvidia",
   },
   autoRecord: {
      label: "Start capturing when AcroClip opens",
      detail: "Your clip shortcut works as soon as it opens. App and game sources wait until they're running.",
      keywords: "auto automatic record launch",
   },
   games: {
      label: "Games",
      names: ["Added games"],
      detail: "Auto captures recognized games. Add one if AcroClip doesn't recognize it.",
      keywords: "game detect recognize list application executable exe",
   },
   folder: {
      label: "Collection folder",
      options: ["Change folder"],
      keywords: "location path directory where storage disk drive save move",
   },
   grouping: {
      label: "Group clips by application",
      detail: "New clips go in a folder per app. Existing clips don't move.",
      keywords: "subfolder organize per game",
   },
   filename: {
      label: "File name",
      options: ["App + date", "Date + app", "Replay + date", "Compact", "Custom"],
      keywords: "filename pattern template naming",
   },
   shareSize: {
      label: "Default shareable size",
      options: ["10 MB", "20 MB", "100 MB", "Custom"],
      detail: "Shareables are compressed to fit under this size. Each clip can still use its own.",
      keywords: "share limit megabytes discord upload",
   },
   autoShare: {
      label: "Automatically create shareables",
      detail: "Makes a shareable after every save. This uses CPU or GPU while you play.",
      keywords: "share discord upload",
   },
   cleanup: {
      label: "Clean up after",
      options: ["7 days", "30 days", "Never", "Custom"],
      detail: "Removes untrimmed recordings kept after a trim and shareables you haven't sent in this long. Your clips stay.",
      keywords: "delete storage space disk untrimmed original trim shareables expire retention old",
   },
   discord: {
      label: "Discord status",
      options: ["Off", "Minimal", "Full"],
      detail: "Shows AcroClip in your Discord activity while you capture.",
      keywords: "activity",
   },
   notifications: {
      label: "Notifications",
      names: ["Save clip", "Capture started and stopped", "Game and app changes", "Errors and warnings"],
      options: ["Banner", "Sound"],
      keywords: "popup toast alert chime beep",
   },
   startWithOS: {
      label: "Start with your computer",
      detail: "Opens when you sign in, so your shortcuts work without opening AcroClip first.",
      keywords: "startup boot login launch windows autostart",
   },
   startInTray: {
      label: "Start in the tray",
      detail: "Starts with the window closed. Open it from the tray icon.",
      keywords: "hidden minimized background quiet startup login",
   },
   reportBug: { label: "Report a bug", detail: "Saves your logs to Downloads, then opens a GitHub issue.", keywords: "issue problem feedback crash" },
   exportLogs: { label: "Export logs", detail: "Save logs and system details as a zip.", keywords: "diagnostics support" },
   resetSettings: { label: "Reset settings & setup", detail: "Reset settings, capture setup or both.", keywords: "defaults onboarding restore" },
   clearCache: { label: "Clear cache", detail: "Deletes thumbnails and playback copies. They rebuild in the background.", keywords: "previews space" },
   clearHistory: { label: "Clear usage history", detail: "Remove logs, usage stats or both.", keywords: "statistics privacy" },
   factoryReset: { label: "Factory reset", detail: "Choose what to remove, then AcroClip restarts.", keywords: "wipe everything" },
   shortcutSheet: { label: "Shortcut sheet", detail: "Every shortcut on one screen.", keywords: "hotkey keyboard cheat" },
} as const satisfies Record<string, SettingCopy>;
type FixedSetting = keyof typeof settingCopy;
export type SettingId = FixedSetting | `shortcut:${ShortcutAction}`;

export interface SettingGroup {
   id: string;
   section: SettingSection;
   title?: string;
   detail?: string;
   items: readonly SettingId[];
   home: boolean;
   more?: SettingSection;
   danger?: boolean;
}

type Shortcut = (typeof shortcutRegistry)[number];
const shortcutGroupTests: { id: string; title: string; detail?: string; test: (item: Shortcut) => boolean }[] = [
   { id: "shortcuts-global", title: "Capture", detail: "Work in any app, including fullscreen games.", test: (item) => item.scope === "global" },
   {
      id: "shortcuts-navigation",
      title: "Navigation",
      detail: "While AcroClip is open.",
      test: (item) => item.scope === "local" && item.page === "all",
   },
   { id: "shortcuts-library", title: "Library", test: (item) => item.page === "library" },
   { id: "shortcuts-player", title: "Player", detail: "While a clip is open.", test: (item) => item.page === "viewer" },
   { id: "shortcuts-settings", title: "Settings", test: (item) => item.page === "settings" },
];
const shortcutGroups = shortcutGroupTests.map(({ test, ...group }): SettingGroup => ({
   ...group,
   section: "shortcuts",
   home: true,
   items: shortcutRegistry.filter(test).map((item) => `shortcut:${item.id}` as const),
}));

export function settingAvailable(id: SettingId, session: { directCapture: boolean }): boolean {
   return id !== "systemPicker" || session.directCapture;
}
export const settingGroups: readonly SettingGroup[] = [
   {
      id: "essentials-clip",
      section: "essentials",
      title: "Clipping",
      items: ["shortcut:toggleRecording", "clip", "overlap", "shortcut:lastClips"],
      home: false,
      more: "clips",
   },
   { id: "essentials-quality", section: "essentials", title: "Quality", items: ["qualityPreset"], home: false, more: "recording" },
   { id: "essentials-saving", section: "essentials", title: "Saving", items: ["folder", "shareSize"], home: false, more: "clips" },
   { id: "essentials-startup", section: "essentials", title: "Startup", items: ["startWithOS", "startInTray", "autoRecord"], home: false, more: "app" },
   { id: "clips-clip", section: "clips", title: "Clip", items: ["clip", "overlap"], home: true },
   { id: "clips-saving", section: "clips", title: "Organisation", items: ["folder", "grouping", "filename"], home: true },
   { id: "clips-shareables", section: "clips", title: "Shareables", items: ["shareSize", "autoShare"], home: true },
   { id: "clips-cleanup", section: "clips", title: "Cleanup", items: ["cleanup"], home: true },
   { id: "recording-sources", section: "recording", items: ["sources", "systemPicker"], home: true },
   { id: "recording-quality", section: "recording", title: "Quality", items: ["quality"], home: true },
   { id: "games", section: "games", items: ["games"], home: true },
   { id: "notifications", section: "notifications", items: ["notifications"], home: true },
   { id: "shortcuts-sheet", section: "shortcuts", items: ["shortcutSheet"], home: true },
   ...shortcutGroups,
   { id: "app-startup", section: "app", title: "Startup", items: ["startWithOS", "startInTray", "autoRecord"], home: true },
   { id: "app-discord", section: "app", title: "Discord", items: ["discord"], home: true },
   { id: "app-troubleshooting", section: "app", title: "Troubleshooting", items: ["reportBug", "exportLogs"], home: true },
   {
      id: "app-maintenance",
      section: "app",
      title: "Maintenance",
      detail: "None of these touch your clips.",
      items: ["resetSettings", "clearCache", "clearHistory", "factoryReset"],
      home: true,
      danger: true,
   },
];

export function sectionLabel(id: SettingSection): string {
   return settingSections.find((section) => section.id === id)!.label;
}

type MatchStrength = 1 | 2 | 3;

function settingTiers(id: SettingId): readonly [string, string, string] {
   if (id.startsWith("shortcut:")) {
      const item = shortcutRegistry.find((entry) => `shortcut:${entry.id}` === id)!;
      return [item.label, "", "shortcut hotkey keybind key binding"];
   }
   const copy: SettingCopy = settingCopy[id as FixedSetting];
   return [[copy.label, ...(copy.names ?? [])].join(" "), (copy.options ?? []).join(" "), `${copy.detail ?? ""} ${copy.keywords ?? ""}`];
}

export function searchWords(text: string): string[] {
   return text
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean);
}

export function searchableText(id: SettingId): string[] {
   if (id.startsWith("shortcut:")) return [shortcutRegistry.find((entry) => `shortcut:${entry.id}` === id)!.label];
   const copy: SettingCopy = settingCopy[id as FixedSetting];
   return [copy.label, ...(copy.names ?? []), ...(copy.options ?? []), ...(copy.detail ? [copy.detail] : [])];
}

/** Updates sit in the sidebar instead of a section, so a search for them has no setting to show. */
export function searchesUpdates(query: string): boolean {
   return searchWords(query).some((word) => word.length > 2 && ["updates", "upgrade", "version"].some((name) => name.startsWith(word)));
}

function matchStrength(id: SettingId, wanted: readonly string[]): MatchStrength | 0 {
   const [names, options, context] = settingTiers(id).map(searchWords) as [string[], string[], string[]];
   let strength: MatchStrength = 3;
   for (const word of wanted) {
      const starts = (list: readonly string[]) => list.some((candidate) => candidate.startsWith(word));
      const found: MatchStrength | 0 = starts(names) ? 3 : starts(options) ? 2 : starts(context) ? 1 : 0;
      if (!found) return 0;
      strength = Math.min(strength, found) as MatchStrength;
   }
   return strength;
}

export function searchSettings(query: string): { group: SettingGroup; items: SettingId[]; strength: MatchStrength }[] {
   const wanted = searchWords(query);
   if (!wanted.length) return [];
   return settingGroups
      .filter((group) => group.home)
      .map((group) => {
         const scored = group.items.map((id) => [id, matchStrength(id, wanted)] as const).filter(([, strength]) => strength > 0);
         return {
            group,
            items: scored.map(([id]) => id),
            strength: Math.max(0, ...scored.map(([, strength]) => strength)) as MatchStrength,
         };
      })
      .filter((result) => result.items.length > 0)
      .sort((a, b) => b.strength - a.strength);
}
