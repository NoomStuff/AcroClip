import { BrowserWindow, screen, type Display, type WebContents } from "electron";
import { sessionClips } from "../shared/clip-session";
import type { AppEvent, Category, Clip, OverlayView, SavingClip } from "../shared/types";
import { overlayPage, preloadScript } from "./app-paths";
import type { LogLevel } from "./diagnostics";
import type { BannerTarget } from "./feedback";

interface ClipOverlayOptions {
   rendererUrl: string | undefined;
   clips: () => readonly Clip[];
   /** The running recording session, while capture is on. */
   recordingSession: () => number | undefined;
   saving: () => SavingClip[];
   merging: () => ReadonlyMap<string, string>;
   categories: () => Category[];
   shareSizeMB: () => number;
   saveShortcut: () => string;
   /** Where capture happens, which is where the game is. */
   target: () => BannerTarget | undefined;
   /** A game in exclusive fullscreen hides every window and minimizes when one takes the focus. */
   exclusiveFullscreen: () => Promise<boolean>;
   /** Makes sure the menu gets the focus, also where Windows holds it back. */
   takeFocus: (window: Buffer) => void;
   /** Gives the focus back to the window that had it when the menu opened. */
   handBack: () => void;
   /** The menu can't show over the game in front. */
   refused: (reason: "exclusive" | "behind") => void;
   log: (message: string, level?: LogLevel) => void;
}

const FOCUS_WAIT_MS = 1000;
/** A little longer than the page takes to fade out. */
const LEAVE_MS = 150;
const windows = process.platform === "win32";
/** Left of any screen, where the waiting window covers nothing. */
const parkedX = -10_000;

/**
 * The last clips, over the game. It takes the mouse and keyboard, so the game lets go of the cursor, and gives them back when it closes.
 * It loads ahead of its key and waits, because starting a page takes longer than a menu should.
 */
export class ClipOverlay {
   private window: BrowserWindow | null = null;
   private painted: Promise<void> = Promise.resolve();
   private shown = false;
   private opening = false;
   private wanted = false;
   private broken = false;
   private sent = "";
   private leaving: ReturnType<typeof setTimeout> | undefined;
   private readonly options: ClipOverlayOptions;

   constructor(options: ClipOverlayOptions) {
      this.options = options;
   }

   get contents(): WebContents | undefined {
      return this.window && !this.window.isDestroyed() ? this.window.webContents : undefined;
   }

   /** Keeps a window loaded and waiting. It costs memory, so only while there's something to clip. */
   prepare(wanted: boolean): void {
      this.wanted = wanted;
      if (wanted && !this.window && !this.broken) this.create();
      else if (!wanted && this.window && !this.shown) this.destroy();
   }

   async toggle(): Promise<void> {
      if (this.shown && !this.leaving) return this.close();
      if (this.opening) return;
      if (this.shown) this.dismiss();
      this.opening = true;
      try {
         if (await this.options.exclusiveFullscreen()) this.options.refused("exclusive");
         else this.open();
      } finally {
         this.opening = false;
      }
   }

   /** The first view, for a page that just loaded. */
   view(): OverlayView {
      const view = this.current();
      this.sent = JSON.stringify(view);
      return view;
   }

   /** Sends the view again if it changed. */
   update(): void {
      if (!this.contents || !this.sent) return;
      const view = this.current();
      const json = JSON.stringify(view);
      if (json === this.sent) return;
      this.sent = json;
      const event: AppEvent = { type: "overlay", view };
      this.contents.send("app-event", event);
   }

   /** Lets the page fade out. The game already has its controls back by then. */
   close(): void {
      if (this.leaving) return;
      this.options.log("overlay: closed");
      if (!this.contents || !this.sent) return this.destroy();
      const event: AppEvent = { type: "overlay-close" };
      this.contents.send("app-event", event);
      if (windows && this.window) {
         this.window.setIgnoreMouseEvents(true);
         if (this.window.isFocused()) this.options.handBack();
      }
      this.leaving = setTimeout(() => this.dismiss(), LEAVE_MS);
   }

   /** Takes the menu off the screen. On Windows its window goes back to waiting, so it opens as quickly the next time. */
   dismiss(): void {
      const { window } = this;
      if (!windows || !this.wanted || !this.sent || !window || window.isDestroyed()) return this.destroy();
      clearTimeout(this.leaving);
      this.leaving = undefined;
      this.shown = false;
      if (window.isFocused()) window.minimize();
      park(window);
      this.update();
   }

   destroy(): void {
      const { window } = this;
      clearTimeout(this.leaving);
      this.leaving = undefined;
      this.window = null;
      this.shown = false;
      this.sent = "";
      if (window && !window.isDestroyed()) {
         // Windows gives the focus of a closed window to AcroClip's other window, and that of a minimized one to the game behind it.
         if (windows && window.isFocused()) window.minimize();
         window.destroy();
      }
      this.prepare(this.wanted);
   }

   private current(): OverlayView {
      const { clips, recordingSession, saving, merging, categories, shareSizeMB, saveShortcut } = this.options;
      const recording = recordingSession();
      return {
         open: this.shown,
         capturing: recording !== undefined,
         clips: sessionClips(clips(), recording, Date.now()),
         saving: saving(),
         merging: Object.fromEntries(merging()),
         categories: categories(),
         shareSizeMB: shareSizeMB(),
         saveShortcut: saveShortcut(),
         platform: process.platform,
      };
   }

   private open(): void {
      this.broken = false;
      const window = this.window ?? this.create();
      this.shown = true;
      this.options.log("overlay: opened");
      window.setBounds(displayOf(this.options.target()).bounds);
      window.setAlwaysOnTop(true, "screen-saver");
      // The page starts while the window is still taking the focus.
      this.update();
      const reveal = () => {
         if (this.window !== window) return;
         if (windows) {
            window.setIgnoreMouseEvents(false);
            window.setFocusable(true);
            window.setSkipTaskbar(true);
         }
         window.show();
         window.focus();
         if (windows) this.options.takeFocus(window.getNativeWindowHandle());
         // Some desktops keep new windows behind a fullscreen one, where the menu would play unseen.
         setTimeout(() => {
            if (this.window !== window || !this.shown || this.leaving || window.isFocused()) return;
            this.destroy();
            this.options.refused("behind");
         }, FOCUS_WAIT_MS);
      };
      if (windows) reveal();
      else void this.painted.then(reveal);
   }

   private create(): BrowserWindow {
      const { bounds } = displayOf(this.options.target());
      const window = new BrowserWindow({
         ...bounds,
         ...(process.platform === "darwin" ? { type: "panel" } : {}),
         // Keeps the waiting window out of Alt+Tab, and from being next in line for the focus.
         ...(windows ? { type: "toolbar", focusable: false } : {}),
         title: "AcroClip clips",
         // Covers the screen without being fullscreen: desktops paint black behind a fullscreen window instead of the game.
         frame: false,
         transparent: true,
         backgroundColor: "#00000000",
         hasShadow: false,
         thickFrame: false,
         roundedCorners: false,
         resizable: false,
         movable: false,
         maximizable: false,
         fullscreenable: false,
         skipTaskbar: true,
         alwaysOnTop: true,
         show: false,
         webPreferences: { preload: preloadScript(), sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
      });
      this.window = window;
      this.painted = new Promise((resolve) => window.once("ready-to-show", resolve));
      const contents = window.webContents;
      const fail = (message: string) => {
         this.options.log(`overlay: ${message}`, "error");
         if (this.window !== window) return;
         this.broken = true;
         this.destroy();
      };
      if (process.platform === "darwin") window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      if (windows) {
         // Only Windows can leave a window out of a recording of the whole screen.
         window.setContentProtection(true);
         park(window);
      }
      window.on("blur", () => this.window === window && this.shown && this.close());
      window.on("closed", () => {
         if (this.window !== window) return;
         // AcroClip may be exiting, and a new window would keep it open. The next capture update asks for one again.
         this.wanted = false;
         this.destroy();
      });
      contents.on("render-process-gone", (_event, details) => {
         if (details.reason !== "clean-exit") fail(`gone (${details.reason}, exit code ${details.exitCode})`);
         else if (this.window === window) this.destroy();
      });
      contents.on("preload-error", (_event, path, error) => this.options.log(`overlay: preload ${path} failed: ${error.message}`, "error"));
      contents.setWindowOpenHandler(() => ({ action: "deny" }));
      contents.on("will-navigate", (event) => event.preventDefault());
      const loaded = this.options.rendererUrl ? window.loadURL(new URL("overlay.html", this.options.rendererUrl).href) : window.loadFile(overlayPage());
      loaded.catch((error: unknown) => this.window === window && fail(`couldn't load: ${error instanceof Error ? error.message : String(error)}`));
      return window;
   }
}

/** Windows zooms a window in each time it shows, edges and all. One that's already showing off screen only has to move. */
function park(window: BrowserWindow): void {
   window.setIgnoreMouseEvents(true);
   const parked = { ...window.getBounds(), x: parkedX };
   window.setBounds(parked);
   // Making a visible window unfocusable moves the focus on to the next one, away from the game that just got it back.
   window.hide();
   window.setFocusable(false);
   window.showInactive();
   // A minimized window comes back where it was.
   window.setBounds(parked);
}

function displayOf(target: BannerTarget | undefined): Display {
   const named = target?.display && screen.getAllDisplays().find((display) => String(display.id) === target.display);
   if (named) return named;
   if (target?.bounds) return screen.getDisplayMatching(windows ? screen.screenToDipRect(null, target.bounds) : target.bounds);
   // A captured window doesn't say which screen it's on, but a game keeps the cursor on its own.
   return screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
}
