import { app } from "electron";
import { notificationDelivery, type NotificationAction } from "../shared/notifications";
import type { AppEvent, BannerOpen, CaptureSource, Clip, NoticeOptions, Preferences, RecorderState } from "../shared/types";
import { bufferedCaptureSource, captureSourceFor, placedBounds } from "../shared/capture-policy";
import { feedbackSound } from "./app-paths";
import type { LogLevel } from "./diagnostics";
import { errorMessage } from "./error-message";
import type { BannerTarget, Feedback, FeedbackDetails } from "./feedback";
import type { MainWindow } from "./main-window";
import {
   bannerOpen,
   captureErrorReport,
   feedbackRequest,
   problemHeading,
   routeNotice,
   type NoticeKind,
   type NoticeSurface,
   type CaptureNoticeKey,
} from "./notice-routing";
import { CaptureTimeout } from "./recorder";
import { RecordingNotices, type RecordingNoticeKind } from "./recording-notices";
import { samePath } from "./safety";
import { SaveFailure, SaveRefused } from "./save-failure";
import { UnseenNotices } from "./unseen-notices";

interface AppNoticesOptions {
   feedback: Feedback;
   window: MainWindow;
   preferences: () => Preferences;
   /** Off while a test shares someone's desktop. */
   sounds: boolean;
   clips: () => readonly Clip[];
   recorderErrored: () => boolean;
   /** Nobody is at the computer, so a sound would only bother someone nearby. */
   away: () => boolean;
   /** Where capture happens, so banners stay off the captured screen or window. */
   captureTarget: () => BannerTarget | undefined;
   /** The screen banners use while nothing is captured. */
   idleTarget: () => BannerTarget | undefined;
   /** The icon of the app being recorded, for capture banners. */
   recordedIcon: () => string | undefined;
   /** Whether an app chosen for capture has closed, which needs choosing it again on Linux. */
   chosenApplicationClosed: () => boolean;
   log: (message: string, level?: LogLevel) => void;
}

const recordingStatus: Record<RecordingNoticeKind, NonNullable<FeedbackDetails["recordingStatus"]>> = {
   "recording-starting": "starting",
   "recording-progress": "starting",
   "recording-started": "recording",
   "game-found": "recording",
   "recording-paused": "paused",
   "recording-resumed": "recording",
   "recording-stopped": "stopped",
   "screen-lost": "warning",
   "screen-back": "recording",
   "critical-error": "error",
};
const clearsCaptureNotice = new Set<RecordingNoticeKind>(["recording-starting", "recording-started", "recording-resumed", "game-found", "screen-back"]);

export function bannerArtwork(thumbnail: string | undefined, icon: string | undefined): FeedbackDetails {
   return thumbnail ? { artwork: thumbnail } : { artwork: icon ?? "", artworkIcon: true };
}

export function captureBannerTarget(status: RecorderState, sources: readonly CaptureSource[], platform: NodeJS.Platform): BannerTarget | undefined {
   const id = bufferedCaptureSource(status).id ?? "";
   return sourceBannerTarget(
      id,
      sources.find((item) => item.id === id),
      platform
   );
}

type ChosenSource = Pick<Preferences, "sourceKind" | "sourceId" | "sourceApplicationId" | "sourceScreen" | "desktopFallback">;

/** Where capture will happen, for the banners shown while the recorder has no source. */
export function chosenBannerTarget(preferences: ChosenSource, sources: readonly CaptureSource[], platform: NodeJS.Platform): BannerTarget | undefined {
   if (preferences.sourceKind === "auto" && !preferences.desktopFallback) return undefined;
   // Auto keeps its fallback screen in the same fields as a chosen one.
   const choice = preferences.sourceKind === "auto" ? { ...preferences, sourceKind: "screen" as const } : preferences;
   const source = captureSourceFor([...sources], choice);
   if (source) return sourceBannerTarget(source.id, source, platform);
   if (choice.sourceKind !== "screen") return undefined;
   const bounds = placedBounds(choice.sourceScreen);
   return sourceBannerTarget(choice.sourceId, bounds && { bounds }, platform);
}

function sourceBannerTarget(id: string, source: Pick<CaptureSource, "bounds" | "displayId"> | undefined, platform: NodeJS.Platform): BannerTarget | undefined {
   const [kind, handle = ""] = id.split(":");
   if (kind === "window" && /^\d+$/.test(handle)) return { window: handle };
   if (kind !== "screen" || !handle) return undefined;
   if (platform === "linux" && !/^\d+$/.test(handle)) return { output: handle };
   if (platform === "darwin") return source?.displayId ? { display: source.displayId } : undefined;
   return source?.bounds ? { bounds: source.bounds } : undefined;
}

/** Routes every notice to the window, the native banner and sounds, and the log. */
export class AppNotices {
   readonly recording: RecordingNotices;
   readonly unseen: UnseenNotices;
   private queue: Promise<void> = Promise.resolve();
   private visibleAction: NotificationAction | null = null;
   private lastTarget: { target: BannerTarget; at: number } | null = null;
   private readonly options: AppNoticesOptions;

   constructor(options: AppNoticesOptions) {
      this.options = options;
      this.unseen = new UnseenNotices(
         () => options.window.shown,
         (event) => options.window.send(event)
      );
      this.recording = new RecordingNotices(
         (entry) => this.recordingNotice(entry.kind, entry.message, entry.detail, entry.error),
         Date.now,
         () => options.chosenApplicationClosed()
      );
      options.feedback.clicked = (open) => this.open(open);
      options.feedback.locate = () => this.capturedScreen() ?? options.idleTarget();
   }

   /** Where capture is, or was a moment ago. */
   capturedScreen(): BannerTarget | undefined {
      const target = this.noteBannerTarget();
      if (!target && this.lastTarget && Date.now() - this.lastTarget.at < 10_000) return this.lastTarget.target;
      return target;
   }

   /** Remembers where capture is, so a banner shown just after capture stops still avoids that screen. */
   noteBannerTarget(): BannerTarget | undefined {
      const target = this.options.captureTarget();
      if (target) this.lastTarget = { target, at: Date.now() };
      return target;
   }

   notice(
      message: string,
      error = false,
      kind: NoticeKind = "info",
      surface: NoticeSurface = "background",
      options: NoticeOptions = {},
      details: FeedbackDetails = {}
   ) {
      const { window } = this.options;
      const route = routeNotice(message, error, kind, surface, options, { preferences: this.options.preferences(), focused: window.shown && window.focused });
      if (route.app) this.send({ type: "notice", ...route.app });
      this.options.log(options.detail ? `${message}. ${options.detail}` : message, error ? "error" : options.tone === "warning" ? "warn" : "info");
      if (!route.feedback) return;
      this.queue = this.queue.then(() => this.showFeedback(message, error, kind, options, details)).catch(() => undefined);
   }

   send(event: AppEvent): void {
      this.unseen.send(event);
   }

   critical(title: string, detail: string, key: CaptureNoticeKey = "capture"): void {
      this.notice(title, true, "critical-error", "background", { key, ...(detail ? { detail } : {}) }, { errorTitle: title });
   }

   /** Reports a failed capture action once, whether the recorder already reported it or not. */
   captureError(error: unknown, surface: NoticeSurface = "background"): void {
      const message = errorMessage(error);
      if (error instanceof SaveRefused) {
         this.notice(message, false, "info", surface === "action" ? "action" : "native", { tone: "warning" });
         return;
      }
      const save = error instanceof SaveFailure;
      const report = captureErrorReport(
         message,
         { save, timedOut: save && error.cause instanceof CaptureTimeout },
         { handled: this.recording.handledError(message), errored: this.options.recorderErrored(), reported: this.recording.hasReportedError }
      );
      if (report.type === "log") this.options.log(message, "error");
      else if (report.type === "critical") this.critical(report.title, report.detail, report.key);
      else if (report.type === "notice") this.notice(message, true, "info", surface);
   }

   /** Hides a banner whose kind the person just turned off. */
   refreshVisibility(): void {
      this.queue = this.queue
         .then(() => {
            if (this.visibleAction && !notificationDelivery(this.options.preferences(), this.visibleAction).banner) {
               this.options.feedback.show("", false, false, { visual: false });
               this.visibleAction = null;
            }
         })
         .catch(() => undefined);
   }

   private showFeedback(text: string, error: boolean, kind: NoticeKind, given: NoticeOptions, details: FeedbackDetails) {
      const warning = !error && given.tone === "warning";
      const heading = (error || warning) && !given.detail && !details.errorTitle ? problemHeading(text) : undefined;
      const message = heading?.title ?? text;
      const options = heading ? { ...given, detail: heading.detail } : given;
      const request = feedbackRequest(error, kind, options, this.options.preferences(), this.visibleAction);
      if (request.visual) this.visibleAction = request.action;
      const sound = request.sound && this.options.sounds ? feedbackSound(request.sound) : undefined;
      const open = details.open ?? bannerOpen(kind);
      this.options.feedback.show(message, error, request.busy, {
         ...(error ? { recordingStatus: "error" as const } : {}),
         ...(warning ? { recordingStatus: "warning" as const, lingers: true } : {}),
         ...details,
         ...(error && options.detail && !details.errorTitle ? { errorTitle: message } : {}),
         ...(open ? { open } : {}),
         ...(options.detail ? { detail: options.detail } : {}),
         completed: request.completed,
         replay: request.replay,
         pulse: request.pulse,
         visual: request.visual,
         preserveBanner: request.preserveBanner,
         ...(sound ? { sound } : {}),
      });
   }

   private recordingNotice(kind: RecordingNoticeKind, message: string, detail: string, error: boolean): void {
      if (clearsCaptureNotice.has(kind)) this.send({ type: "notice-clear", key: "capture" });
      const icon = kind === "game-found" || kind === "recording-resumed" ? this.options.recordedIcon() : undefined;
      const artwork: FeedbackDetails = icon ? { artwork: icon, artworkIcon: true } : { recordingStatus: recordingStatus[kind] };
      this.notice(
         message,
         error,
         kind,
         "background",
         {
            key: "capture",
            ...(detail ? { detail } : {}),
            ...(kind === "screen-lost" ? { tone: "warning" as const, silent: this.options.away() } : {}),
         },
         { ...artwork, ...(error ? { errorTitle: message } : {}) }
      );
   }

   /** Brings up the main window on what a banner or the menu over a game points at. */
   open(open: BannerOpen | undefined): void {
      const window = this.options.window.open();
      if (!window) return;
      // AcroClip is still in the background when a banner is clicked, since that belongs to the helper process.
      if (process.platform === "darwin") app.focus({ steal: true });
      window.focus();
      const clip = open && "clip" in open ? this.bannerClip(open) : undefined;
      const target: BannerOpen | undefined = open && "clip" in open ? (clip ? { ...open, clip: clip.id } : undefined) : open;
      if (!target) return;
      const event: AppEvent = { type: "open", open: target };
      this.unseen.whenPageReady(() => {
         if (!window.isDestroyed()) window.webContents.send("app-event", event);
      });
   }

   private bannerClip(open: Extract<BannerOpen, { clip: string }>): Clip | undefined {
      const clips = this.options.clips();
      const path = open.path;
      return clips.find((item) => item.id === open.clip) ?? (path ? clips.find((item) => samePath(item.path, path)) : undefined);
   }
}
