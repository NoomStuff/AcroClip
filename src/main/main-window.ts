import { app, BrowserWindow, nativeImage, screen, Tray, type WebContents } from "electron";
import type { AppEvent, RecorderState } from "../shared/types";
import { iconFile, iconPath, preloadScript, rendererPage } from "./app-paths";
import { basename } from "node:path";
import { isPackagedApp, windowsAppId } from "./identity";
import { launcherPath, releaseSplash } from "./splash";
import { trayStatus } from "./tray";
import type { LogLevel } from "./diagnostics";

interface MainWindowOptions {
   rendererUrl: string | undefined;
   /** Whether the first window waits in the tray, as after a login start. */
   startsInTray: () => boolean;
   quitting: () => boolean;
   /** Closing the window asks to exit where the desktop has no tray to come back from. */
   closeRequested: () => void;
   /** A new window or a reloaded page, which knows nothing the old one was told. */
   pageReset: () => void;
   /** The page navigated in place, loaded again, or lost its renderer, so what it held is released. */
   pageReleased: (reason: "navigation" | "reload" | "gone") => void;
   visibilityChanged: (visible: boolean) => void;
   focusChanged: () => void;
   log: (message: string, level?: LogLevel) => void;
}

export class MainWindow {
   private window: BrowserWindow | null = null;
   private hiddenPage = false;
   private firstWindow = true;
   private capturingIcons = false;
   private readonly options: MainWindowOptions;

   constructor(options: MainWindowOptions) {
      this.options = options;
   }

   get current(): BrowserWindow | undefined {
      return this.window && !this.window.isDestroyed() ? this.window : undefined;
   }

   get contents(): WebContents | undefined {
      return this.current?.webContents;
   }

   /** On screen and not hidden by the page itself, as when the renderer reports the document hidden. */
   get shown(): boolean {
      const window = this.current;
      return !!window && window.isVisible() && !window.isMinimized() && !this.hiddenPage;
   }

   get focused(): boolean {
      return !!this.current?.isFocused();
   }

   send(event: AppEvent): void {
      const window = this.current;
      if (!window) return;
      if (event.type !== "visibility" && !this.shown) return;
      window.webContents.send("app-event", event);
   }

   setPageHidden(hidden: boolean): void {
      if (hidden === this.hiddenPage) return;
      this.hiddenPage = hidden;
      this.visibilityChanged();
   }

   /** Reopens the window, also when it's minimized. */
   open(): BrowserWindow | undefined {
      if (this.current?.isMinimized()) this.current.restore();
      this.reopen();
      return this.current;
   }

   hide(): void {
      this.current?.hide();
   }

   /** Shows the window, or makes one, which shows itself once its page is ready. */
   reopen(): void {
      if (!this.current) this.create();
      else this.current.show();
   }

   setCapturing(capturing: boolean): void {
      this.capturingIcons = capturing;
      if (this.window) this.showCapturing(this.window);
   }

   /** Opens the first window. A login start into the tray leaves the page unloaded until someone asks for it. */
   start(): void {
      // Icons on Linux are SVGs that only a page can decode, so its page always loads.
      if (process.platform === "linux" || !this.options.startsInTray()) return this.create();
      this.firstWindow = false;
      this.visibilityChanged();
      releaseSplash();
   }

   create(): void {
      this.hiddenPage = false;
      this.options.pageReset();
      const workArea = process.platform === "linux" ? screen.getPrimaryDisplay().workAreaSize : { width: 1380, height: 900 };
      const window = new BrowserWindow({
         width: Math.min(1380, workArea.width),
         height: Math.min(900, workArea.height),
         minWidth: Math.min(980, workArea.width),
         minHeight: Math.min(680, workArea.height),
         backgroundColor: "#0d0c0f",
         frame: process.platform !== "win32",
         titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
         title: "AcroClip",
         icon: iconPath(),
         show: false,
         webPreferences: { preload: preloadScript(), sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      this.window = window;
      const contents = window.webContents;
      if (process.platform === "linux") window.removeMenu();
      if (this.capturingIcons) this.showCapturing(window);
      if (!isPackagedApp()) {
         contents.on("before-input-event", (event, input) => {
            const inspectShortcut =
               input.key === "F12" ||
               (input.key.toLowerCase() === "i" && (process.platform === "darwin" ? input.meta && input.alt : input.control && input.shift));
            if (input.type !== "keyDown" || input.isAutoRepeat || !inspectShortcut) return;
            event.preventDefault();
            contents.toggleDevTools();
         });
      }
      if (process.platform === "win32") {
         window.setAppDetails({
            appId: windowsAppId(),
            // Windows dev runs a branded copy of Electron, so only an unbranded electron.exe needs the icon file.
            appIconPath: basename(process.execPath).toLowerCase() === "electron.exe" ? iconPath() : process.execPath,
            appIconIndex: 0,
            relaunchDisplayName: "AcroClip",
            relaunchCommand: isPackagedApp() ? `"${launcherPath()}"` : `"${process.execPath}" "${app.getAppPath()}"`,
         });
      }
      window.once("ready-to-show", () => {
         const stayInTray = this.firstWindow && this.options.startsInTray();
         this.firstWindow = false;
         // Chromium takes a window that never showed for a visible one, and keeps animating its page.
         if (stayInTray) window.hide();
         else window.show();
         releaseSplash();
      });
      // In-app navigation uses pushState, and did-start-loading fires for those too.
      contents.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
         if (!isMainFrame) return;
         if (!isSameDocument) {
            this.hiddenPage = false;
            this.options.pageReset();
         }
         this.options.pageReleased(isSameDocument ? "navigation" : "reload");
      });
      const visibilityChanged = () => this.visibilityChanged();
      window.on("focus", this.options.focusChanged);
      window.on("blur", this.options.focusChanged);
      window.on("show", visibilityChanged);
      window.on("hide", visibilityChanged);
      window.on("minimize", visibilityChanged);
      window.on("restore", visibilityChanged);
      window.on("close", (event) => {
         if (this.options.quitting()) return;
         event.preventDefault();
         if (process.platform === "linux") this.options.closeRequested();
         else window.hide();
      });
      contents.on("render-process-gone", (_event, details) => {
         this.options.log(`renderer: gone (${details.reason}, exit code ${details.exitCode})`, details.reason === "clean-exit" ? "info" : "error");
         this.options.pageReleased("gone");
      });
      window.on("unresponsive", () => this.options.log("renderer: window stopped responding", "warn"));
      window.on("responsive", () => this.options.log("renderer: window responds again"));
      contents.on("preload-error", (_event, path, error) => this.options.log(`renderer: preload ${path} failed: ${error.stack ?? error.message}`, "error"));
      contents.setWindowOpenHandler(() => ({ action: "deny" }));
      contents.on("will-navigate", (event, url) => {
         if (url !== this.contents?.getURL()) event.preventDefault();
      });
      if (this.options.rendererUrl) void window.loadURL(this.options.rendererUrl);
      else void window.loadFile(rendererPage());
   }

   private visibilityChanged(): void {
      const visible = this.shown;
      this.options.visibilityChanged(visible);
      this.send({ type: "visibility", visible });
   }

   private showCapturing(window: BrowserWindow): void {
      if (window.isDestroyed()) return;
      if (process.platform === "win32")
         window.setOverlayIcon(this.capturingIcons ? appIcon("recording-overlay.png") : null, this.capturingIcons ? "Capturing" : "");
      else if (process.platform !== "darwin") window.setIcon(appIcon(this.capturingIcons ? "icon-recording.png" : "icon.png"));
   }
}

export function appIcon(file: string): Electron.NativeImage {
   const image = nativeImage.createFromPath(iconFile(file));
   if (image.isEmpty()) throw new Error("AcroClip's app icon is missing. Rebuild the app icons.");
   return image;
}

export function trayIcon(capturing = false): Electron.NativeImage {
   return appIcon(capturing ? "icon-recording.png" : "icon.png").resize({ width: 20, height: 20 });
}

interface AppTrayActions {
   open: () => void;
   reveal: () => void;
   toggleRecording: () => void;
   saveClip: (seconds?: number) => void;
   copyLastClip: () => void;
   exit: () => void;
   capturingChanged: (capturing: boolean) => void;
}

export type TrayUpdate = (status: RecorderState, starting: boolean, shorter?: readonly number[]) => void;

export function createAppTray(actions: AppTrayActions): TrayUpdate {
   // The status updater holds the tray, so Electron does not garbage-collect its icon.
   const tray = new Tray(trayIcon());
   tray.on("double-click", actions.reveal);
   return trayStatus(tray, {
      open: actions.open,
      toggleRecording: actions.toggleRecording,
      saveClip: actions.saveClip,
      copyLastClip: actions.copyLastClip,
      exit: actions.exit,
      showCapturing: (capturing) => {
         tray.setImage(trayIcon(capturing));
         if (process.platform === "darwin") app.dock?.setIcon(appIcon(capturing ? "icon-recording.png" : "icon.png"));
         actions.capturingChanged(capturing);
      },
   });
}
