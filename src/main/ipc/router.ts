import { ipcMain, type IpcMainEvent, type WebContents } from "electron";
import { invokeChannels, previewFrameDone, sendChannels, type InvokeMethod, type InvokeResult, type SendMethod } from "../../shared/ipc-channels";
import type { NoticeSurface } from "../notice-routing";
import type { LogLevel } from "../diagnostics";
import { errorMessage } from "../error-message";
import { CaptureClosed } from "../recorder";

interface ChannelPolicy {
   /** Waits until the collection opened, since it reads or changes it. */
   collection: boolean;
   /** Refused once exit begins, since it would change what exit is settling. */
   changes: boolean;
   /** How a failure reaches the person: a notice, the log only because the window reports it, or the capture error path. */
   failure: "notice" | "log" | "capture";
}

const free: ChannelPolicy = { collection: false, changes: false, failure: "notice" };
const library: ChannelPolicy = { collection: true, changes: false, failure: "notice" };
const libraryChange: ChannelPolicy = { collection: true, changes: true, failure: "notice" };
const local: ChannelPolicy = { collection: false, changes: false, failure: "log" };
const libraryLocal: ChannelPolicy = { collection: true, changes: false, failure: "log" };
const preference: ChannelPolicy = { collection: false, changes: true, failure: "log" };

const policies: Record<InvokeMethod, ChannelPolicy> = {
   state: free,
   sources: free,
   games: free,
   gameCatalog: free,
   gameIcons: free,
   recordingCapabilities: free,
   previewSource: local,
   listenAudio: local,
   monitorAudio: local,
   audioDevices: free,
   captureShortcut: free,
   savePreferences: preference,
   autosavePreferences: preference,
   chooseFolder: free,
   startRecording: { collection: false, changes: true, failure: "capture" },
   saveClip: { collection: false, changes: true, failure: "capture" },
   stopRecording: { collection: false, changes: false, failure: "capture" },
   choosePortal: free,
   restorePortal: free,
   forgetPortal: free,
   createShareable: libraryChange,
   cancelJob: library,
   renameClip: libraryChange,
   createFolder: libraryChange,
   renameFolder: libraryChange,
   moveFolder: libraryChange,
   deleteFolder: libraryChange,
   moveClips: libraryChange,
   tagClips: libraryChange,
   deleteClip: libraryChange,
   deleteClips: libraryChange,
   undoDelete: library,
   category: libraryChange,
   reveal: library,
   copyFile: library,
   clipViewed: library,
   setCover: libraryChange,
   setNotes: libraryChange,
   recordView: libraryLocal,
   keyframes: libraryLocal,
   resetPreferences: library,
   clearCache: library,
   cleanUpNow: libraryChange,
   clearHistory: free,
   factoryReset: free,
   statsSummary: libraryLocal,
   reportError: local,
   exportLogs: free,
   reportBug: free,
   trimClip: library,
   trimSources: libraryLocal,
   openFile: library,
   openWithApps: library,
   openWith: library,
   chooseOpenWith: library,
   reorderCategory: library,
   playback: local,
   cancelPlayback: local,
   loudness: libraryLocal,
   keyframe: libraryLocal,
   refresh: library,
   checkUpdate: free,
   downloadUpdate: free,
   revealUpdate: free,
   openUpdateRelease: free,
   installUpdate: library,
   overlay: libraryLocal,
   openClip: libraryLocal,
   exit: free,
};

/** All the menu over a game may ask for. It reports failures itself, since the main window is out of sight then. */
const overlayMethods: ReadonlySet<InvokeMethod | SendMethod> = new Set([
   "overlay",
   "closeOverlay",
   "openClip",
   "playback",
   "loudness",
   "keyframe",
   "renameClip",
   "tagClips",
   "copyFile",
   "deleteClip",
   "undoDelete",
   "reportError",
]);

interface IpcRouterOptions {
   contents: () => WebContents | undefined;
   overlay: () => WebContents | undefined;
   collectionReady: () => Promise<void>;
   closing: () => boolean;
   notice: (message: string, surface: NoticeSurface) => void;
   captureError: (error: unknown) => void;
   log: (message: string, level?: LogLevel) => void;
}

type InvokeHandler<M extends InvokeMethod> = (...args: unknown[]) => InvokeResult<M> | Promise<InvokeResult<M>>;

/** Registers handlers by DesktopAPI method, so each returns what the window expects, and applies every channel's policy in one place. */
export class IpcRouter {
   private readonly options: IpcRouterOptions;

   constructor(options: IpcRouterOptions) {
      this.options = options;
   }

   handle<M extends InvokeMethod>(method: M, handler: InvokeHandler<M>): void {
      const channel = invokeChannels[method];
      const policy = policies[method];
      ipcMain.handle(channel, async (event, ...args: unknown[]) => {
         const overlay = this.fromOverlay(method, event.sender);
         if (!overlay && event.sender !== this.options.contents()) throw new Error("Unknown window");
         try {
            if (policy.collection) await this.options.collectionReady();
            if (policy.changes && this.options.closing()) throw new Error("AcroClip is preparing to exit. Keep the app open to make changes.");
            return await handler(...args);
         } catch (error) {
            if (overlay) this.options.log(`overlay: ${channel}: ${errorMessage(error)}`, "warn");
            else if (policy.failure === "capture") this.options.captureError(error);
            else if (policy.failure === "log") {
               if (!(error instanceof CaptureClosed)) this.options.log(`${channel}: ${errorMessage(error)}`, "warn");
            } else this.options.notice(errorMessage(error), "action");
            throw error;
         }
      });
   }

   on(method: SendMethod, listener: (event: IpcMainEvent, ...args: unknown[]) => void): void {
      ipcMain.on(sendChannels[method], (event, ...args: unknown[]) => {
         if (event.sender === this.options.contents() || this.fromOverlay(method, event.sender)) listener(event, ...args);
      });
   }

   private fromOverlay(method: InvokeMethod | SendMethod, sender: WebContents): boolean {
      return overlayMethods.has(method) && sender === this.options.overlay();
   }

   onPreviewFrameDone(listener: () => void): void {
      ipcMain.on(previewFrameDone, (event) => {
         if (event.sender === this.options.contents()) listener();
      });
   }
}
