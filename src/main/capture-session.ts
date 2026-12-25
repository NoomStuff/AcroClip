import type { RecorderState } from "../shared/types";
import type { RecordingNotices } from "./recording-notices";
import { errorMessage } from "./error-message";

interface StartOptions {
   quiet?: boolean;
   restart?: boolean;
}

// A start that is still running while a stop waits for it keeps showing as starting, so the window doesn't flicker to stopped.
type SessionPhase =
   | { name: "idle" }
   | { name: "starting"; run: Promise<void>; restart: boolean }
   | { name: "stopping"; run: Promise<void>; start: Promise<void> | undefined }
   | { name: "restarting"; cancelled: boolean };

type SaveCheck = { kind: "allowed" } | { kind: "off" } | { kind: "refused"; message: string };

export interface CaptureSessionOptions {
   status: () => RecorderState;
   notices: Pick<RecordingNotices, "startFailed" | "stoppingRequested" | "stopFailed" | "restartKind" | "startingDetail">;
   /** Why capture can't start for reasons outside the session, such as unfinished setup or a test run. */
   refusal: () => string | undefined;
   /** Runs synchronously once a start passes the rules, before any work. */
   announce: (options: StartOptions) => void;
   /** Prepares and starts the recorder. checkpoint throws once exit begins, so a late start doesn't spawn capture. */
   launch: (checkpoint: () => void) => Promise<void>;
   halt: () => Promise<void>;
   changed: () => void;
}

export const exitStartRefusal = "AcroClip is preparing to exit. Keep the app open to capture.";
export const exitSaveRefusal = "AcroClip is preparing to exit. Keep the app open to save another clip.";
export const startSaveRefusal = "Capture is still starting. Save again once it's running.";
export const restartSaveRefusal = "Capture is restarting to apply your settings. Save again once it's back.";

const recorderActive = (state: RecorderState["state"]) => state === "starting" || state === "recording" || state === "waiting";

/**
 * Owns what the app asked capture to do. The recorder's status stays the truth for what native capture does,
 * so the session combines both instead of mirroring recorder states.
 */
export class CaptureSession {
   private phase: SessionPhase = { name: "idle" };
   private exiting = false;
   private resumeAfterExit = false;
   private readonly options: CaptureSessionOptions;

   constructor(options: CaptureSessionOptions) {
      this.options = options;
   }

   // Read through a call, since TypeScript keeps a narrowed field narrowed across awaits.
   current(): SessionPhase {
      return this.phase;
   }

   get closing(): boolean {
      return this.exiting;
   }

   get capturing(): boolean {
      const { state } = this.options.status();
      return state === "recording" || state === "waiting";
   }

   /** Capture runs, is on its way, or is restarting to apply settings. */
   get active(): boolean {
      const { name } = this.current();
      return recorderActive(this.options.status().state) || name === "starting" || name === "restarting";
   }

   get starting(): boolean {
      const phase = this.current();
      return phase.name === "starting" || (phase.name === "stopping" && !!phase.start);
   }

   /** Capture stopped to apply settings and comes back by itself. */
   get restarting(): boolean {
      const phase = this.current();
      return (phase.name === "restarting" && !phase.cancelled) || (phase.name === "starting" && phase.restart);
   }

   /** Waits for a start in progress, whatever its outcome. */
   async settled(): Promise<void> {
      const phase = this.current();
      await (phase.name === "starting" ? phase.run : phase.name === "stopping" ? phase.start : undefined)?.catch(() => undefined);
   }

   async start(options: StartOptions = {}): Promise<void> {
      const before = this.current();
      if (before.name === "stopping") await before.run.catch(() => undefined);
      const phase = this.current();
      if (phase.name === "restarting" && !this.exiting) {
         // Capture comes back on its own once the settings apply.
         if (phase.cancelled) this.uncancelRestart();
         return;
      }
      const refusal = this.options.refusal() ?? (this.exiting ? exitStartRefusal : this.active ? "Capture is already running." : undefined);
      if (refusal) throw new Error(refusal);
      this.options.announce(options);
      const run = this.options.launch(() => {
         if (this.exiting) throw new Error(exitStartRefusal);
      });
      this.phase = { name: "starting", run, restart: options.restart === true };
      this.options.changed();
      try {
         await run;
      } catch (error) {
         this.options.notices.startFailed(errorMessage(error));
         throw error;
      } finally {
         const after = this.current();
         if (after.name === "starting" && after.run === run) this.phase = { name: "idle" };
         else if (after.name === "stopping" && after.start === run) this.phase = { ...after, start: undefined };
         this.options.changed();
      }
   }

   async stop(): Promise<void> {
      const phase = this.current();
      if (phase.name === "stopping") return phase.run;
      if (phase.name === "restarting") {
         // The restart already stops the recorder, so this only keeps it from coming back.
         if (!phase.cancelled) {
            this.phase = { name: "restarting", cancelled: true };
            this.options.notices.stoppingRequested(false);
            this.options.changed();
         }
         return;
      }
      if (phase.name !== "starting" && !recorderActive(this.options.status().state)) return;
      this.options.notices.stoppingRequested(false);
      const start = phase.name === "starting" ? phase.run : undefined;
      const run = (async () => {
         await start?.catch(() => undefined);
         await this.halt();
      })();
      this.phase = { name: "stopping", run, start };
      try {
         await run;
      } finally {
         const after = this.current();
         if (after.name === "stopping" && after.run === run) this.phase = { name: "idle" };
      }
   }

   /** Stops capture to apply settings that need a new recorder, and finishRestart starts it again. A capture the person is stopping stays stopped. */
   async beginRestart(): Promise<void> {
      await this.settled();
      const before = this.current();
      if (before.name === "stopping") {
         await before.run.catch(() => undefined);
         return;
      }
      if (before.name !== "idle") throw new Error("Capture is changing. Try again in a moment.");
      this.phase = { name: "restarting", cancelled: false };
      this.options.notices.stoppingRequested(true);
      this.options.changed();
      try {
         if (recorderActive(this.options.status().state)) await this.halt();
      } catch (error) {
         if (this.current().name === "restarting") this.phase = { name: "idle" };
         this.options.changed();
         throw error;
      }
   }

   /** Ends a restart once its settings applied or failed. Capture comes back unless it was stopped meanwhile, and waits while an exit is undecided. */
   finishRestart(): void {
      const phase = this.current();
      if (phase.name !== "restarting") return;
      this.phase = { name: "idle" };
      if (!phase.cancelled && this.exiting) this.resumeAfterExit = true;
      else if (!phase.cancelled) this.resume();
      this.options.changed();
   }

   saveCheck(): SaveCheck {
      if (this.exiting) return { kind: "refused", message: exitSaveRefusal };
      if (this.capturing) return { kind: "allowed" };
      if (this.restarting) return { kind: "refused", message: restartSaveRefusal };
      if (this.current().name === "starting") return { kind: "refused", message: startSaveRefusal };
      return { kind: "off" };
   }

   beginExit(): void {
      this.exiting = true;
   }

   /** Exit was cancelled or failed, so capture rules apply again and a restart held for the exit resumes. */
   reopen(): void {
      this.exiting = false;
      if (!this.resumeAfterExit) return;
      this.resumeAfterExit = false;
      this.resume();
   }

   /** The recorder's state plus what only the session knows: a start that hasn't reached the recorder yet, and restarts. */
   view(): RecorderState {
      const current = this.options.status();
      const phase = this.current();
      const between = phase.name === "restarting" && !phase.cancelled && current.state === "stopped";
      const exposed: RecorderState =
         between || (this.starting && current.state === "stopped") ? { ...current, state: "starting", message: "Starting capture" } : current;
      const { startingDetail, restartKind } = this.options.notices;
      const restarting = restartKind ?? (between ? "capture" : undefined);
      return { ...exposed, ...(startingDetail === undefined ? {} : { startingDetail }), ...(restarting ? { restarting } : {}) };
   }

   private uncancelRestart(): void {
      this.phase = { name: "restarting", cancelled: false };
      this.options.notices.stoppingRequested(true);
      this.options.changed();
   }

   private resume(): void {
      // A failed resume reports itself through the recording notices.
      void this.start({ quiet: true, restart: true }).catch(() => undefined);
   }

   private async halt(): Promise<void> {
      try {
         await this.options.halt();
      } catch (error) {
         this.options.notices.stopFailed();
         throw error;
      }
   }
}
