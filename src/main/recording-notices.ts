import type { RecorderState } from "../shared/types";

export type RecordingNoticeKind =
   | "recording-starting"
   | "recording-started"
   | "recording-progress"
   | "game-found"
   | "recording-paused"
   | "recording-resumed"
   | "recording-stopped"
   | "screen-lost"
   | "screen-back"
   | "critical-error";
export interface RecordingNotice {
   kind: RecordingNoticeKind;
   message: string;
   detail: string;
   error: boolean;
}
export type CaptureMode = "auto" | "app" | "screen";

// Fullscreen games minimize on alt-tab, so a quick switch away is not reported as lost.
export const PAUSE_AFTER_MS = 3000;
// Windows can hold the screen back this long after a permission prompt or the lock screen, and that isn't worth a warning.
export const SCREEN_RETURNS_MS = 20_000;
const ARMED_AFTER_MS = 1500;
// Hooking game captures usually start within seconds, so the spinner holds longer before calling them armed.
const SOURCE_READY_MS = 10_000;

const idle = (current: RecorderState) => current.state === "waiting" || (current.state === "recording" && current.sourceKind === "waiting");

export class RecordingNotices {
   private active = false;
   private confirmed = false;
   private stopping = false;
   private restarting = false;
   private quiet = false;
   private restartStart = false;
   private switchSettling = false;
   private mode: CaptureMode = "screen";
   private appKnown = true;
   private pendingText = "";
   private source = "";
   private held = "";
   private seen = false;
   private adopting = false;
   private switchingSource = false;
   private idleSince: number | undefined;
   private lostSince: number | undefined;
   private coveredAt: number | undefined;
   private readonly reportedErrors = new Set<string>();
   private readonly publish: (notice: RecordingNotice) => void;
   private readonly now: () => number;
   private readonly sourceClosed: () => boolean;
   // Linux capture follows one window of one process, so a reopened app must be chosen again.
   constructor(publish: (notice: RecordingNotice) => void, now: () => number = Date.now, sourceClosed: () => boolean = () => false) {
      this.publish = publish;
      this.now = now;
      this.sourceClosed = sourceClosed;
   }

   starting(source: string, options: { mode: CaptureMode; quiet?: boolean; appKnown?: boolean; restart?: boolean }): void {
      this.active = true;
      this.restartStart = options.restart === true;
      this.switchSettling = false;
      this.confirmed = this.stopping = this.restarting = false;
      this.quiet = options.quiet === true;
      this.mode = options.mode;
      this.appKnown = options.appKnown !== false;
      this.idleSince = this.lostSince = this.coveredAt = undefined;
      this.pendingText = source;
      this.source = source;
      this.held = "";
      this.seen = this.adopting = false;
      this.reportedErrors.clear();
      this.emit("recording-starting", "Starting capture…");
   }

   switching(mode: CaptureMode): void {
      if (!this.active) return;
      this.mode = mode;
      this.switchingSource = true;
   }

   switched(): void {
      if (!this.switchingSource) return;
      this.switchingSource = false;
      this.switchSettling = true;
      this.held = "";
      this.seen = false;
      this.adopting = true;
      this.idleSince = this.lostSince = undefined;
   }

   get restartKind(): "capture" | "source" | undefined {
      if (!this.active) return undefined;
      if (this.switchingSource || (this.switchSettling && !this.stopping)) return "source";
      return (this.stopping && this.restarting) || (this.restartStart && !this.confirmed && !this.stopping) ? "capture" : undefined;
   }

   get startingDetail(): string | undefined {
      return this.active && !this.confirmed && !this.stopping ? this.pendingText : undefined;
   }

   private progress(detail: string): void {
      if (detail === this.pendingText) return;
      this.pendingText = detail;
      this.emit("recording-progress", "Starting capture…", detail);
   }

   stoppingRequested(restart = false): void {
      if (!this.active) return;
      this.stopping = true;
      this.restarting = restart;
   }

   stopFailed(): void {
      this.stopping = false;
   }

   startFailed(message: string): void {
      if (this.active) this.fail(message);
      else if (this.reportedErrors.size) this.reportedErrors.add(message);
   }

   get hasReportedError(): boolean {
      return this.reportedErrors.size > 0;
   }

   handledError(message: string): boolean {
      return this.reportedErrors.has(message);
   }

   state(current: RecorderState, exiting = false): void {
      if (!this.active) return;
      if (current.state === "error") {
         this.fail(current.message);
         return;
      }
      if (current.state === "stopped") {
         if (exiting) this.active = false;
         else if (this.stopping) {
            this.active = false;
            if (!this.restarting) this.emit("recording-stopped", "Capture stopped");
         } else if (this.confirmed) this.fail("");
         return;
      }
      const name = current.sourceName ?? "";
      const footage = current.state === "recording" && current.availableSeconds > 0 && !idle(current) && name !== "";
      if (footage) this.source = name;
      if (this.stopping || this.switchingSource) return;
      if (current.portalPicking) {
         this.idleSince = this.lostSince = undefined;
         if (!this.confirmed) this.progress(current.message || "Choose a screen in the system picker");
         else {
            this.held = "";
            this.seen = false;
            this.adopting = true;
         }
         return;
      }
      if (current.desktopCovered && current.state === "waiting") {
         this.coveredAt = this.now();
         this.idleSince = this.lostSince = undefined;
         return;
      }
      const target = idle(current) ? "" : this.mode === "auto" ? (footage && current.sourceKind === "app" ? name : "") : footage ? name : this.held;
      if (!this.confirmed) this.beforeConfirmed(current, footage, target);
      else if (this.adopting) this.adopt(current, target);
      else this.follow(target, current.message);
   }

   private beforeConfirmed(current: RecorderState, footage: boolean, target: string): void {
      if (idle(current)) {
         this.idleSince ??= this.now();
         const reason = current.message || (this.mode === "auto" ? "Waiting for game" : this.mode === "app" ? "Waiting for the app" : "Waiting for source");
         if (this.now() - this.idleSince < (current.sourceKind === "waiting" ? ARMED_AFTER_MS : SOURCE_READY_MS)) {
            this.progress(reason);
            return;
         }
         this.confirmed = true;
         if (this.mode === "app" && current.sourceKind === "waiting") {
            const detail = this.appKnown
               ? "It isn't open yet. Capture starts when it opens."
               : "The window you chose has closed. Choose the app again on the Capture page.";
            this.publish({ kind: this.quiet ? "recording-paused" : "recording-started", message: reason, detail, error: false });
         } else if (current.sourceKind === "screen") {
            this.screenLost(reason);
         } else this.emit("recording-started", "Capture started", reason);
         return;
      }
      this.idleSince = undefined;
      if (current.state === "starting") this.progress(current.message && current.message !== "Starting capture" ? current.message : "Preparing capture");
      else if (current.state === "recording" && current.availableSeconds <= 0) this.progress("Waiting for source");
      else if (footage) {
         this.confirmed = true;
         this.held = target;
         this.seen = target !== "";
         this.emit("recording-started", "Capture started");
      }
   }

   private adopt(current: RecorderState, target: string): void {
      if (target !== "") {
         this.switchSettling = false;
         this.held = target;
         this.seen = true;
         this.adopting = false;
         this.idleSince = undefined;
         return;
      }
      // Waiting or footage-less states from a new source are not news, so only idle sources settle early.
      this.idleSince ??= this.now();
      if (this.now() - this.idleSince < (idle(current) && current.sourceKind === "waiting" ? ARMED_AFTER_MS : SOURCE_READY_MS)) return;
      this.idleSince = undefined;
      this.adopting = this.switchSettling = false;
   }

   private get screenReturning(): boolean {
      return this.mode === "screen" && this.coveredAt !== undefined && this.now() - this.coveredAt < SCREEN_RETURNS_MS;
   }

   private follow(target: string, reason: string): void {
      if (target === this.held) {
         this.lostSince = undefined;
         return;
      }
      if (target === "") {
         this.lostSince ??= this.now();
         if (this.now() - this.lostSince < PAUSE_AFTER_MS || this.screenReturning) return;
         const lost = this.held;
         this.held = "";
         this.lostSince = undefined;
         if (this.mode === "screen") this.screenLost(reason);
         else if (this.mode === "app")
            this.emit(
               "recording-paused",
               "Capture paused",
               this.sourceClosed() ? `${lost} closed. Reopen it and choose it again.` : `Lost ${lost}. Capture resumes when it's back.`
            );
         return;
      }
      this.lostSince = undefined;
      this.held = target;
      const again = this.seen;
      this.seen = true;
      if (this.mode === "auto") this.emit("game-found", "Now capturing", target);
      else if (again && this.mode === "screen") this.emit("screen-back", "Capture resumed", "The screen is back");
      else if (again) this.emit("recording-resumed", "Capture resumed", `${target} is back`);
      else this.emit("recording-resumed", "Now capturing", target);
   }

   /** A screen isn't expected to go away, unlike an app that closes, so this is a warning instead of a pause. */
   private screenLost(reason: string): void {
      const detail = reason.startsWith("A game in exclusive fullscreen")
         ? "The game is in exclusive fullscreen. Switch it to borderless to capture it."
         : "Nothing new is recorded until the screen is back.";
      this.emit("screen-lost", "Can't capture the screen", detail);
   }

   private fail(message: string): void {
      this.active = false;
      this.reportedErrors.add(message);
      const title = this.confirmed ? "Capture stopped unexpectedly" : "Couldn't start capture";
      this.emit("critical-error", title, withoutTitle(message, title));
   }

   private emit(kind: RecordingNoticeKind, message: string, detail = this.source): void {
      if (this.quiet && (kind === "recording-starting" || kind === "recording-progress" || kind === "recording-started")) return;
      this.publish({ kind, message, detail, error: kind === "critical-error" });
   }
}

function withoutTitle(message: string, title: string): string {
   const [first = "", ...rest] = message.split(/(?<=\.)\s+/);
   return first.replace(/\.$/, "").toLowerCase() === title.toLowerCase() ? rest.join(" ") : message;
}
