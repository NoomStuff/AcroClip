import { contextBridge, ipcRenderer } from "electron";
import { eventChannels, invokeChannels, previewFrameDone, sendChannels } from "../shared/ipc-channels";
import type { InvokeMethod, SendMethod } from "../shared/ipc-channels";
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
type Channels = Record<string, string>;
const methods = (channels: Channels, call: (channel: string, args: unknown[]) => unknown) =>
   Object.fromEntries(Object.entries(channels).map(([method, channel]) => [method, (...args: unknown[]) => call(channel, args)]));
const api: DesktopAPI = {
   ...(methods(invokeChannels, (channel, args) => ipcRenderer.invoke(channel, ...args)) as Pick<DesktopAPI, InvokeMethod>),
   ...(methods(sendChannels, (channel, args) => ipcRenderer.send(channel, ...args)) as Pick<DesktopAPI, SendMethod>),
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
