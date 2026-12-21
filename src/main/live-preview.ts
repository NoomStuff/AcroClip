import { session } from "electron";
import type { AudioLevels, Preferences, PreviewFrame } from "../shared/types";
import { portalScreenId, previewCaptureSource } from "../shared/capture-policy";
import type { CaptureSession } from "./capture-session";
import type { CaptureSources } from "./capture-sources";
import type { LogLevel } from "./diagnostics";
import { errorMessage } from "./error-message";
import { isWaylandSession } from "./linux-session";
import type { MainWindow } from "./main-window";
import type { Recorder } from "./recorder";

export interface LivePreviewOptions {
   recorder: Pick<Recorder, "status" | "setPreview" | "setMeters" | "capabilities">;
   sources: Pick<CaptureSources, "cached" | "preview">;
   preferences: () => Preferences;
   session: Pick<CaptureSession, "closing" | "capturing">;
   window: MainWindow;
   /** Off while a test shares someone's desktop. */
   privateDesktop: boolean;
   log: (message: string, level?: LogLevel) => void;
}

const METER_FLUSH_MS = 33;

/** The capture source's live preview and audio meters on the Capture page, which run only while the window shows them. */
export class LivePreview {
   private sourceId: string | null = null;
   private owner: string | null = null;
   private fromRecorder = false;
   private framePending = false;
   private metersShown = false;
   private levels: { capture: number; microphone: number; additional: Record<string, number> } = { capture: 0, microphone: 0, additional: {} };
   private meterFlush: ReturnType<typeof setTimeout> | null = null;
   private readonly options: LivePreviewOptions;

   constructor(options: LivePreviewOptions) {
      this.options = options;
   }

   async select(requested: string | null, owner: string | undefined): Promise<void> {
      const { recorder, window } = this.options;
      if (requested === null) {
         if (owner && owner !== this.owner) return;
         this.owner = null;
         this.clear();
         return;
      }
      // On Wayland a second screen share would open another portal picker.
      const capabilities = process.platform === "linux" ? await recorder.capabilities() : null;
      const fromRecorder = !!capabilities?.captureBackend;
      if (fromRecorder && !capabilities?.nativePreview) throw new Error("Live preview is unavailable in this Wayland session.");
      if (requested === portalScreenId && !fromRecorder) throw new Error("There's no preview for a screen your desktop picked.");
      const preferences = this.options.preferences();
      if (!window.shown || !preferences.setupComplete) throw new Error("Open Capture to preview the capture source.");
      const selected = previewCaptureSource(this.options.sources.cached, preferences, recorder.status);
      if (!selected || selected.id !== requested) throw new Error("That screen or app is gone, so there's nothing to preview.");
      this.sourceId = requested;
      this.owner = owner ?? null;
      this.fromRecorder = fromRecorder;
      this.sync();
   }

   clear(): void {
      this.sourceId = null;
      this.sync();
   }

   /** The page that asked for the preview is gone, so it can't answer the frame in flight either. */
   pageReleased(): void {
      this.sourceId = null;
      this.framePending = false;
      this.sync();
   }

   pageReset(): void {
      this.metersShown = false;
      this.options.recorder.setMeters(false);
      this.pageReleased();
   }

   frame(frame: PreviewFrame): void {
      if (!this.fromRecorder || !this.sourceId || !this.options.window.shown) return;
      const contents = this.options.window.contents;
      if (!contents || this.framePending) return;
      this.framePending = true;
      contents.send("preview-frame", frame);
   }

   frameDone(): void {
      this.framePending = false;
   }

   showMeters(shown: boolean): void {
      this.metersShown = shown;
      this.options.recorder.setMeters(shown && this.options.window.shown);
   }

   visibilityChanged(visible: boolean): void {
      this.options.recorder.setMeters(this.metersShown && visible);
      if (!visible) this.clear();
   }

   audioLevels(levels: AudioLevels): void {
      if (!this.metersShown || !this.options.window.shown) return;
      this.levels.capture = levels.capture * 100;
      this.levels.microphone = levels.microphone * 100;
      for (const [id, level] of Object.entries(levels.additional ?? {})) this.levels.additional[id] = level * 100;
      this.meterFlush ??= setTimeout(() => {
         this.meterFlush = null;
         if (this.metersShown) this.options.window.send({ type: "audio-levels", levels: this.levels });
         this.levels = { capture: this.levels.capture, microphone: this.levels.microphone, additional: {} };
      }, METER_FLUSH_MS);
   }

   sync(): void {
      const source = this.options.sources.cached.find((item) => item.id === this.sourceId);
      this.options.recorder.setPreview(
         this.fromRecorder && !!this.sourceId && this.options.window.shown && !this.options.session.closing,
         source ? { sourceKind: source.kind, sourceId: source.id, ...(source.processId ? { pid: source.processId } : {}) } : null
      );
   }

   /** Lets the window capture the chosen source for its preview and play audio, and nothing else. */
   installPermissions(): void {
      const { window } = this.options;
      session.defaultSession.setDisplayMediaRequestHandler(
         (request, callback) => {
            if (request.frame !== window.contents?.mainFrame || !request.videoRequested || request.audioRequested || !this.allowed()) {
               callback(null);
               return;
            }
            void this.displaySource()
               .then((selected) => callback(selected ? { video: selected } : null))
               .catch((error: unknown) => {
                  this.options.log(`Preview source failed: ${errorMessage(error)}`, "warn");
                  callback(null);
               });
         },
         { useSystemPicker: false }
      );
      session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) =>
         callback(
            webContents === window.contents &&
               ((permission === "fullscreen" && details.isMainFrame && !!window.current?.isVisible()) ||
                  (permission === "display-capture" && this.allowed()) ||
                  (permission === "media" && details.isMainFrame && "mediaTypes" in details && details.mediaTypes?.length === 0 && this.allowed()) ||
                  (permission === "media" && "mediaTypes" in details && details.mediaTypes?.length === 1 && details.mediaTypes[0] === "audio"))
         )
      );
      session.defaultSession.setPermissionCheckHandler(
         (webContents, permission, _origin, details) =>
            webContents === window.contents &&
            ((permission === "fullscreen" && details.isMainFrame && !!window.current?.isVisible()) ||
               (permission === "display-capture" && details.isMainFrame && this.allowed()) ||
               (permission === "media" && details.mediaType === "audio"))
      );
   }

   private allowed(): boolean {
      return !!this.sourceId && this.options.window.shown && !this.options.session.closing && !isWaylandSession() && this.options.privateDesktop;
   }

   /** The desktop source for the requested preview, unless the request went stale while sources were listed. */
   private async displaySource(): Promise<Electron.DesktopCapturerSource | undefined> {
      const requested = this.sourceId;
      if (!requested) return undefined;
      const owner = this.owner;
      const { sourceKind, sourceId } = this.options.preferences();
      const available = await this.options.sources.preview(requested);
      const preferences = this.options.preferences();
      const status = this.options.recorder.status;
      const stale =
         !this.allowed() ||
         this.sourceId !== requested ||
         this.owner !== owner ||
         preferences.sourceKind !== sourceKind ||
         preferences.sourceId !== sourceId ||
         (sourceKind === "auto" &&
            (!this.options.session.capturing ||
               (status.sourceKind === "screen" && !preferences.desktopFallback) ||
               (status.sourceId !== requested && !(requested.startsWith("window:") && requested.split(":")[1] === status.sourceId?.split(":")[1]))));
      return stale ? undefined : available.find((source) => source.id === requested);
   }
}
