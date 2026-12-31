import { notificationDelivery, type NotificationAction, type NotificationPreferences } from "../shared/notifications";
import type { BannerOpen, NoticeOptions } from "../shared/types";
import type { RecordingNoticeKind } from "./recording-notices";

export type NoticeSurface = "action" | "background" | "native" | "app";
export type NoticeKind = "info" | "saving" | "saved" | "save-note" | "update" | RecordingNoticeKind;

const notificationAction: Record<NoticeKind, NotificationAction> = {
   info: "error",
   saving: "saveClip",
   saved: "saveClip",
   "save-note": "saveClip",
   update: "updateReady",
   "recording-starting": "capture",
   "recording-progress": "capture",
   "recording-started": "capture",
   "game-found": "source",
   "recording-paused": "source",
   "recording-resumed": "source",
   "recording-stopped": "capture",
   "screen-lost": "error",
   "screen-back": "error",
   "critical-error": "error",
};
const feedbackSounds: Partial<Record<NoticeKind, string>> = {
   saving: "clip-load.wav",
   saved: "clip-success.wav",
   "recording-starting": "capture-load.wav",
   "recording-started": "capture-on.wav",
   "recording-stopped": "capture-off.wav",
};
const problemSound = "critical-error.wav";
export const shareableFailed = "Couldn't make shareable";

export function bannerOpen(kind: NoticeKind): BannerOpen | undefined {
   if (kind === "update") return { update: true };
   return kind.startsWith("screen-") || kind.startsWith("recording-") || kind.startsWith("game-") ? { page: "recording" } : undefined;
}

/** Splits "What happened. What to do." so the banner's title says what happened. */
export function problemHeading(message: string): { title: string; detail: string } | undefined {
   const [, title, detail] = /^(.{1,34}?)\.\s+(.+)$/s.exec(message) ?? [];
   return title && detail ? { title, detail } : undefined;
}

// Warnings share the error settings, so their banner can't be turned off either.
function noticeAction(error: boolean, kind: NoticeKind, options: NoticeOptions): NotificationAction {
   return error || options.tone === "warning" ? "error" : notificationAction[kind];
}

interface NoticeRoute {
   app: ({ message: string; error: boolean } & NoticeOptions) | null;
   feedback: boolean;
}

export function routeNotice(
   message: string,
   error: boolean,
   kind: NoticeKind,
   surface: NoticeSurface,
   options: NoticeOptions,
   context: { preferences: NotificationPreferences; focused: boolean }
): NoticeRoute {
   const feedback = surface === "background" || surface === "native";
   const banner = feedback && notificationDelivery(context.preferences, noticeAction(error, kind, options)).banner;
   const serious = error || options.tone === "warning";
   // Someone just did this and is watching, so it only waits as a pill when a later success can clear it.
   if (surface === "action") return { app: { message, error, keep: error && !!options.key, ...options }, feedback };
   if (surface === "app" || (surface === "background" && serious))
      return { app: { message, error, keep: serious, ...options, toast: surface === "app" ? context.focused : !banner }, feedback };
   return { app: null, feedback };
}

interface FeedbackRequest {
   action: NotificationAction;
   visual: boolean;
   preserveBanner: boolean;
   sound?: string;
   busy: boolean;
   completed: boolean;
   replay: boolean;
   pulse: boolean;
}

export function feedbackRequest(
   error: boolean,
   kind: NoticeKind,
   options: NoticeOptions,
   preferences: NotificationPreferences,
   visibleAction: NotificationAction | null
): FeedbackRequest {
   const action = noticeAction(error, kind, options);
   const delivery = notificationDelivery(preferences, action);
   const file = options.silent ? undefined : error || options.tone === "warning" ? problemSound : feedbackSounds[kind];
   return {
      action,
      visual: delivery.banner,
      preserveBanner: !delivery.banner && visibleAction !== action,
      ...(delivery.sound && file ? { sound: file } : {}),
      busy: kind === "saving" || kind === "recording-starting" || kind === "recording-progress",
      completed: kind === "saved",
      replay: kind === "saving" || kind === "recording-starting",
      pulse: kind === "recording-started",
   };
}

export type CaptureNoticeKey = "capture" | "save" | "save-timeout";
type CaptureErrorReport =
   { type: "ignore" } | { type: "log" } | { type: "critical"; title: string; detail: string; key: CaptureNoticeKey } | { type: "notice" };

export function captureErrorReport(
   message: string,
   failure: { save: boolean; timedOut: boolean },
   recorder: { handled: boolean; errored: boolean; reported: boolean }
): CaptureErrorReport {
   if (recorder.handled) return { type: "ignore" };
   if (!failure.save) return { type: "notice" };
   if (recorder.errored && recorder.reported) return { type: "log" };
   if (failure.timedOut) return { type: "critical", title: "Capture didn't respond in time", detail: "", key: "save-timeout" };
   return { type: "critical", title: "Couldn't save clip", detail: message, key: "save" };
}
