import { defaultPreferences } from "./defaults";
import type { Preferences } from "./types";

export const resetParts = ["settings", "cache", "logs", "stats", "layout"] as const;
export type ResetPart = (typeof resetParts)[number];

export interface ResetPartCopy {
   label: string;
   detail: string;
}

export const resetPartCopy: Record<ResetPart, ResetPartCopy> = {
   settings: {
      label: "Settings and capture setup",
      detail: "Every setting, shortcut, audio source and custom game. Setup opens again, starting from the default collection folder.",
   },
   cache: {
      label: "Cache",
      detail: "Thumbnails, hover previews and playback copies. They rebuild in the background.",
   },
   logs: {
      label: "Logs",
      detail: "App and recorder logs, and the record of past runs. Bug reports made afterwards start from scratch.",
   },
   stats: {
      label: "Usage stats",
      detail: "This collection's history of capture time, saves, views and shares. Stats start over.",
   },
   layout: {
      label: "Layout",
      detail: "Panel sizes, the library view and its section order.",
   },
};

// Setup keys reopen setup on reset. A new preference is a plain setting unless listed here.
export const recordingSetupKeys = [
   "sourceKind",
   "sourceId",
   "desktopFallback",
   "clipSeconds",
   "recordingPresetVersion",
   "recordingSizeVersion",
   "resolutionLimit",
   "quality",
   "customWidth",
   "customHeight",
   "customFPS",
   "customCQ",
   "allowSoftwareEncoder",
   "systemPicker",
   "replayMemoryMB",
   "microphone",
   "microphoneDevice",
   "captureAudio",
   "captureVolume",
   "captureMuted",
   "microphoneVolume",
   "microphoneMuted",
   "audioSourcesVersion",
   "audioSources",
] as const satisfies ReadonlyArray<keyof Preferences>;

// Never reset in place: the clips live there.
const keptKeys: ReadonlyArray<keyof Preferences> = ["collection", "setupComplete"];

export interface PreferenceResetParts {
   settings: boolean;
   setup: boolean;
}

export const preferenceResetCopy: Record<keyof PreferenceResetParts, ResetPartCopy> = {
   settings: {
      label: "Settings",
      detail: "Shortcuts, notifications, shareables, games, file names and startup go back to their defaults.",
   },
   setup: {
      label: "Capture setup",
      detail: "Capture source, quality, clip length and audio go back to their defaults, and setup opens again.",
   },
};

export function resetPreferenceGroups(current: Preferences, parts: PreferenceResetParts): Preferences {
   const defaults = structuredClone(defaultPreferences);
   const next = { ...current };
   const setup: ReadonlyArray<keyof Preferences> = recordingSetupKeys;
   for (const key of Object.keys(defaults) as Array<keyof Preferences>) {
      if (keptKeys.includes(key)) continue;
      if (setup.includes(key) ? parts.setup : parts.settings) Object.assign(next, { [key]: defaults[key] });
   }
   if (parts.setup) next.setupComplete = false;
   return next;
}

export interface HistoryParts {
   logs: boolean;
   stats: boolean;
}

export function factoryResetDetail(parts: readonly ResetPart[]): string {
   const names = parts.map((part) => resetPartCopy[part].label.toLowerCase());
   const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}` : names[0]!;
   const setup = parts.includes("settings") ? " and opens setup" : "";
   return `Removes ${list}, then restarts${setup}. Clips, tags and shareables aren't touched. This can't be undone.`;
}
