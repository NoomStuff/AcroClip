import { contextBridge, ipcRenderer } from "electron";
import { eventChannels, invokeChannels, previewFrameDone, sendChannels } from "../shared/ipc-channels";
import type { AppEvent, DesktopAPI, PreviewFrame } from "../shared/types";
const previewListeners = new Set<(frame: PreviewFrame) => void>();
// The app sends the next frame only after an answer, so answer every frame, even with no listener.
ipcRenderer.on(eventChannels.previewFrame, (_, frame: PreviewFrame) => {
   try {
      for (const listener of previewListeners) listener(frame);
   } finally {
      ipcRenderer.send(previewFrameDone);
   }
});
const api: DesktopAPI = {
   state: () => ipcRenderer.invoke(invokeChannels.state),
   sources: (options) => ipcRenderer.invoke(invokeChannels.sources, options),
   games: () => ipcRenderer.invoke(invokeChannels.games),
   gameCatalog: () => ipcRenderer.invoke(invokeChannels.gameCatalog),
   gameIcons: (executables) => ipcRenderer.invoke(invokeChannels.gameIcons, executables),
   recordingCapabilities: () => ipcRenderer.invoke(invokeChannels.recordingCapabilities),
   previewSource: (sourceId, owner) => ipcRenderer.invoke(invokeChannels.previewSource, sourceId, owner),
   listenAudio: (source) => ipcRenderer.invoke(invokeChannels.listenAudio, source),
   monitorAudio: (enabled) => ipcRenderer.invoke(invokeChannels.monitorAudio, enabled),
   audioDevices: (kind) => ipcRenderer.invoke(invokeChannels.audioDevices, kind),
   captureShortcut: (enabled) => ipcRenderer.invoke(invokeChannels.captureShortcut, enabled),
   savePreferences: (value, changedKeys, options) => ipcRenderer.invoke(invokeChannels.savePreferences, value, changedKeys, options),
   autosavePreferences: (value, changedKeys) => ipcRenderer.invoke(invokeChannels.autosavePreferences, value, changedKeys),
   chooseFolder: () => ipcRenderer.invoke(invokeChannels.chooseFolder),
   startRecording: () => ipcRenderer.invoke(invokeChannels.startRecording),
   choosePortal: (kind, reuse = false) => ipcRenderer.invoke(invokeChannels.choosePortal, kind, reuse),
   restorePortal: () => ipcRenderer.invoke(invokeChannels.restorePortal),
   forgetPortal: (kind) => ipcRenderer.invoke(invokeChannels.forgetPortal, kind),
   stopRecording: () => ipcRenderer.invoke(invokeChannels.stopRecording),
   saveClip: (seconds?: number) => ipcRenderer.invoke(invokeChannels.saveClip, seconds),
   createShareable: (id, target) => ipcRenderer.invoke(invokeChannels.createShareable, id, target),
   cancelJob: (id) => ipcRenderer.invoke(invokeChannels.cancelJob, id),
   renameClip: (id, name) => ipcRenderer.invoke(invokeChannels.renameClip, id, name),
   createFolder: (parent, name) => ipcRenderer.invoke(invokeChannels.createFolder, parent, name),
   renameFolder: (path, name) => ipcRenderer.invoke(invokeChannels.renameFolder, path, name),
   moveFolder: (path, destination) => ipcRenderer.invoke(invokeChannels.moveFolder, path, destination),
   deleteFolder: (path) => ipcRenderer.invoke(invokeChannels.deleteFolder, path),
   moveClip: (id, destination) => ipcRenderer.invoke(invokeChannels.moveClip, id, destination),
   deleteClip: (id, shareId, scope) => ipcRenderer.invoke(invokeChannels.deleteClip, id, shareId, scope),
   deleteClips: (ids) => ipcRenderer.invoke(invokeChannels.deleteClips, ids),
   category: (action, value) => ipcRenderer.invoke(invokeChannels.category, action, value),
   reveal: (path) => ipcRenderer.invoke(invokeChannels.reveal, path),
   copyFile: (path) => ipcRenderer.invoke(invokeChannels.copyFile, path),
   clipViewed: (id) => ipcRenderer.invoke(invokeChannels.clipViewed, id),
   recordView: (event) => ipcRenderer.invoke(invokeChannels.recordView, event),
   keyframes: (clipId) => ipcRenderer.invoke(invokeChannels.keyframes, clipId),
   resetPreferences: (parts) => ipcRenderer.invoke(invokeChannels.resetPreferences, parts),
   clearCache: () => ipcRenderer.invoke(invokeChannels.clearCache),
   clearHistory: (parts) => ipcRenderer.invoke(invokeChannels.clearHistory, parts),
   factoryReset: (parts) => ipcRenderer.invoke(invokeChannels.factoryReset, parts),
   statsSummary: (from) => ipcRenderer.invoke(invokeChannels.statsSummary, from),
   reportError: (error) => ipcRenderer.invoke(invokeChannels.reportError, error),
   exportLogs: () => ipcRenderer.invoke(invokeChannels.exportLogs),
   reportBug: () => ipcRenderer.invoke(invokeChannels.reportBug),
   trimClip: (id, start, end, mode) => ipcRenderer.invoke(invokeChannels.trimClip, id, start, end, mode),
   openFile: (path) => ipcRenderer.invoke(invokeChannels.openFile, path),
   openWithApps: (path) => ipcRenderer.invoke(invokeChannels.openWithApps, path),
   openWith: (path, appId) => ipcRenderer.invoke(invokeChannels.openWith, path, appId),
   chooseOpenWith: (path) => ipcRenderer.invoke(invokeChannels.chooseOpenWith, path),
   reorderCategory: (id, beforeId) => ipcRenderer.invoke(invokeChannels.reorderCategory, id, beforeId),
   dragFile: (path) => ipcRenderer.send(sendChannels.dragFile, path),
   showMeters: (shown) => ipcRenderer.send(sendChannels.showMeters, shown),
   watchFilterLevels: (filters) => ipcRenderer.send(sendChannels.watchFilterLevels, filters),
   previewAudio: (sourceId, preview) => ipcRenderer.send(sendChannels.previewAudio, { sourceId, preview }),
   pageVisibility: (hidden) => ipcRenderer.send(sendChannels.pageVisibility, hidden),
   playback: (path, track, requestId, options) => ipcRenderer.invoke(invokeChannels.playback, path, track, requestId, options),
   cancelPlayback: (requestId) => ipcRenderer.invoke(invokeChannels.cancelPlayback, requestId),
   loudness: (path) => ipcRenderer.invoke(invokeChannels.loudness, path),
   refresh: () => ipcRenderer.invoke(invokeChannels.refresh),
   checkUpdate: () => ipcRenderer.invoke(invokeChannels.checkUpdate),
   downloadUpdate: () => ipcRenderer.invoke(invokeChannels.downloadUpdate),
   revealUpdate: () => ipcRenderer.invoke(invokeChannels.revealUpdate),
   openUpdateRelease: () => ipcRenderer.invoke(invokeChannels.openUpdateRelease),
   installUpdate: () => ipcRenderer.invoke(invokeChannels.installUpdate),
   window: (action) => ipcRenderer.send(sendChannels.window, action),
   exit: () => ipcRenderer.invoke(invokeChannels.exit),
   onEvent: (listener) => {
      const handler = (_: Electron.IpcRendererEvent, event: AppEvent) => listener(event);
      ipcRenderer.on(eventChannels.appEvent, handler);
      return () => {
         ipcRenderer.removeListener(eventChannels.appEvent, handler);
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
