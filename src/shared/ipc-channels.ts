import type { DesktopAPI } from "./types";

export type SendMethod = "dragFile" | "showMeters" | "watchFilterLevels" | "previewAudio" | "pageVisibility" | "window";
export type InvokeMethod = Exclude<keyof DesktopAPI, SendMethod | "onEvent" | "onPreviewFrame">;
export type InvokeResult<M extends InvokeMethod> = Awaited<ReturnType<DesktopAPI[M]>>;

export const invokeChannels = {
   state: "state",
   sources: "sources",
   games: "games",
   gameCatalog: "game-catalog",
   gameIcons: "game-icons",
   recordingCapabilities: "recording-capabilities",
   previewSource: "preview-source",
   listenAudio: "listen-audio",
   monitorAudio: "monitor-audio",
   audioDevices: "audio-devices",
   captureShortcut: "capture-shortcut",
   savePreferences: "preferences",
   autosavePreferences: "preferences-autosave",
   chooseFolder: "choose-folder",
   startRecording: "record-start",
   choosePortal: "portal-choose",
   restorePortal: "portal-restore",
   forgetPortal: "portal-forget",
   stopRecording: "record-stop",
   saveClip: "record-save",
   createShareable: "share",
   cancelJob: "cancel-job",
   renameClip: "rename",
   createFolder: "folder-create",
   renameFolder: "folder-rename",
   moveFolder: "folder-move",
   deleteFolder: "folder-delete",
   moveClips: "clips-move",
   tagClips: "clips-tag",
   deleteClip: "delete",
   deleteClips: "delete-many",
   category: "category",
   reveal: "reveal",
   copyFile: "copy-file",
   clipViewed: "clip-viewed",
   recordView: "stats-view",
   keyframes: "keyframes",
   resetPreferences: "preferences-reset",
   clearCache: "cache-clear",
   clearHistory: "history-clear",
   factoryReset: "factory-reset",
   statsSummary: "stats-summary",
   reportError: "diagnostics-error",
   exportLogs: "logs-export",
   reportBug: "bug-report",
   trimClip: "trim",
   openFile: "open-file",
   openWithApps: "open-with-list",
   openWith: "open-with",
   chooseOpenWith: "open-with-choose",
   reorderCategory: "category-reorder",
   playback: "playback",
   cancelPlayback: "cancel-playback",
   loudness: "loudness",
   refresh: "refresh",
   checkUpdate: "update-check",
   downloadUpdate: "update-download",
   revealUpdate: "update-reveal",
   openUpdateRelease: "update-release",
   installUpdate: "update-install",
   exit: "exit",
} as const satisfies Record<InvokeMethod, string>;

export const sendChannels = {
   dragFile: "drag",
   showMeters: "meters",
   watchFilterLevels: "filter-levels",
   previewAudio: "audio-preview",
   pageVisibility: "page-visibility",
   window: "window",
} as const satisfies Record<SendMethod, string>;

/** Main sends these to the window. */
export const eventChannels = { appEvent: "app-event", previewFrame: "preview-frame" } as const;
/** The window answers each preview frame on this channel, so main sends the next one. */
export const previewFrameDone = "preview-frame-done";
