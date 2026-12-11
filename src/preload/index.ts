import { contextBridge, ipcRenderer } from "electron";
import type { AppEvent, DesktopAPI, PreviewFrame } from "../shared/types";
const previewListeners = new Set<(frame: PreviewFrame) => void>();
// The app sends the next frame only after an answer, so answer every frame, even with no listener.
ipcRenderer.on("preview-frame", (_, frame: PreviewFrame) => {
   try {
      for (const listener of previewListeners) listener(frame);
   } finally {
      ipcRenderer.send("preview-frame-done");
   }
});
const api: DesktopAPI = {
   state: () => ipcRenderer.invoke("state"),
   sources: (options) => ipcRenderer.invoke("sources", options),
   games: () => ipcRenderer.invoke("games"),
   gameCatalog: () => ipcRenderer.invoke("game-catalog"),
   gameIcons: (executables) => ipcRenderer.invoke("game-icons", executables),
   recordingCapabilities: () => ipcRenderer.invoke("recording-capabilities"),
   previewSource: (sourceId, owner) => ipcRenderer.invoke("preview-source", sourceId, owner),
   listenAudio: (source) => ipcRenderer.invoke("listen-audio", source),
   monitorAudio: (enabled) => ipcRenderer.invoke("monitor-audio", enabled),
   audioDevices: (kind) => ipcRenderer.invoke("audio-devices", kind),
   captureShortcut: (enabled) => ipcRenderer.invoke("capture-shortcut", enabled),
   savePreferences: (value, changedKeys, options) => ipcRenderer.invoke("preferences", value, changedKeys, options),
   autosavePreferences: (value, changedKeys) => ipcRenderer.invoke("preferences-autosave", value, changedKeys),
   chooseFolder: () => ipcRenderer.invoke("choose-folder"),
   startRecording: () => ipcRenderer.invoke("record-start"),
   choosePortal: (kind, reuse = false) => ipcRenderer.invoke("portal-choose", kind, reuse),
   restorePortal: () => ipcRenderer.invoke("portal-restore"),
   forgetPortal: (kind) => ipcRenderer.invoke("portal-forget", kind),
   stopRecording: () => ipcRenderer.invoke("record-stop"),
   saveClip: (seconds?: number) => ipcRenderer.invoke("record-save", seconds),
   createShareable: (id, target) => ipcRenderer.invoke("share", id, target),
   cancelJob: (id) => ipcRenderer.invoke("cancel-job", id),
   renameClip: (id, name) => ipcRenderer.invoke("rename", id, name),
   createFolder: (parent, name) => ipcRenderer.invoke("folder-create", parent, name),
   renameFolder: (path, name) => ipcRenderer.invoke("folder-rename", path, name),
   moveFolder: (path, destination) => ipcRenderer.invoke("folder-move", path, destination),
   deleteFolder: (path) => ipcRenderer.invoke("folder-delete", path),
   moveClip: (id, destination) => ipcRenderer.invoke("clip-move", id, destination),
   deleteClip: (id, shareId, scope) => ipcRenderer.invoke("delete", id, shareId, scope),
   category: (action, value) => ipcRenderer.invoke("category", action, value),
   reveal: (path) => ipcRenderer.invoke("reveal", path),
   copyFile: (path) => ipcRenderer.invoke("copy-file", path),
   clipViewed: (id) => ipcRenderer.invoke("clip-viewed", id),
   recordView: (event) => ipcRenderer.invoke("stats-view", event),
   keyframes: (clipId) => ipcRenderer.invoke("keyframes", clipId),
   resetPreferences: (parts) => ipcRenderer.invoke("preferences-reset", parts),
   clearCache: () => ipcRenderer.invoke("cache-clear"),
   clearHistory: (parts) => ipcRenderer.invoke("history-clear", parts),
   factoryReset: (parts) => ipcRenderer.invoke("factory-reset", parts),
   statsSummary: (from) => ipcRenderer.invoke("stats-summary", from),
   reportError: (error) => ipcRenderer.invoke("diagnostics-error", error),
   exportLogs: () => ipcRenderer.invoke("logs-export"),
   reportBug: () => ipcRenderer.invoke("bug-report"),
   trimClip: (id, start, end, mode) => ipcRenderer.invoke("trim", id, start, end, mode),
   openFile: (path) => ipcRenderer.invoke("open-file", path),
   openWithApps: (path) => ipcRenderer.invoke("open-with-list", path),
   openWith: (path, appId) => ipcRenderer.invoke("open-with", path, appId),
   chooseOpenWith: (path) => ipcRenderer.invoke("open-with-choose", path),
   reorderCategory: (id, beforeId) => ipcRenderer.invoke("category-reorder", id, beforeId),
   dragFile: (path) => ipcRenderer.send("drag", path),
   showMeters: (shown) => ipcRenderer.send("meters", shown),
   pageVisibility: (hidden) => ipcRenderer.send("page-visibility", hidden),
   playback: (path, track, requestId, options) => ipcRenderer.invoke("playback", path, track, requestId, options),
   cancelPlayback: (requestId) => ipcRenderer.invoke("cancel-playback", requestId),
   loudness: (path) => ipcRenderer.invoke("loudness", path),
   refresh: () => ipcRenderer.invoke("refresh"),
   checkUpdate: () => ipcRenderer.invoke("update-check"),
   downloadUpdate: () => ipcRenderer.invoke("update-download"),
   revealUpdate: () => ipcRenderer.invoke("update-reveal"),
   openUpdateRelease: () => ipcRenderer.invoke("update-release"),
   installUpdate: () => ipcRenderer.invoke("update-install"),
   window: (action) => ipcRenderer.send("window", action),
   exit: () => ipcRenderer.invoke("exit"),
   onEvent: (listener) => {
      const handler = (_: Electron.IpcRendererEvent, event: AppEvent) => listener(event);
      ipcRenderer.on("app-event", handler);
      return () => {
         ipcRenderer.removeListener("app-event", handler);
      };
   },
   onPreviewFrame: (listener) => {
      previewListeners.add(listener);
      return () => {
         previewListeners.delete(listener);
      };
   },
};
contextBridge.exposeInMainWorld("acroClip", api);
