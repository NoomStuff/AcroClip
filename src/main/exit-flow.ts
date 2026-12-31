import { app, dialog } from "electron";
import type { AppNotices } from "./app-notices";
import type { CaptureSession } from "./capture-session";
import type { CollectionService } from "./collection";
import type { LogLevel } from "./diagnostics";
import { errorMessage } from "./error-message";
import { pendingExitDecision } from "./lifecycle";
import type { MainWindow } from "./main-window";
import type { Recorder } from "./recorder";
import type { SaveFlow } from "./save-flow";
import { fadeForExit } from "./splash";
import type { UsageCheckpoint } from "./usage-checkpoint";
import type { UsageTracking } from "./usage-tracking";

interface ExitFlowOptions {
   session: Pick<CaptureSession, "beginExit" | "reopen" | "settled" | "capturing" | "active" | "start">;
   preferencesSettled: () => Promise<void>;
   saves: Pick<SaveFlow, "merging" | "mergesSettled">;
   recorder: Pick<Recorder, "status" | "stop" | "close">;
   collections: Pick<CollectionService, "finishFileChanges" | "pendingJobs" | "runner">;
   window: MainWindow;
   usage: Pick<UsageTracking, "endCapture" | "windowVisible">;
   checkpoint: Pick<UsageCheckpoint, "settle">;
   notices: Pick<AppNotices, "notice" | "captureError">;
   /** Whether capture starts by itself, as after an update that didn't install. */
   autoCapture: () => boolean;
   release: () => void;
   log: (message: string, level?: LogLevel) => void;
}

interface PrepareOptions {
   update?: boolean;
   progress?: (message: string) => void;
}

function unfinishedWork(saves: number, shareables: number): string {
   return [
      saves ? `${saves} clip${saves === 1 ? " is" : "s are"} still saving` : "",
      shareables ? `${shareables} shareable${shareables === 1 ? " is" : "s are"} still being made` : "",
   ]
      .filter(Boolean)
      .join(" and ");
}

/** Settles saves, merges and shareables before AcroClip exits, asking the person when that would lose work. */
export class ExitFlow {
   private quitting = false;
   private exiting: Promise<boolean> | null = null;
   private restoreFade = (): void => undefined;
   private readonly options: ExitFlowOptions;

   constructor(options: ExitFlowOptions) {
      this.options = options;
   }

   get final(): boolean {
      return this.quitting;
   }

   /** Exits after the person confirms losing work, if any. Runs then before the services close. */
   async exit(then: () => Promise<void> = async () => undefined): Promise<boolean> {
      if (!(await this.prepare())) return false;
      try {
         await this.settleRecords();
      } catch (error) {
         this.options.session.reopen();
         throw error;
      }
      this.quitting = true;
      await then();
      this.options.release();
      return true;
   }

   private async settleRecords(): Promise<void> {
      // Settings held back during capture apply once the recorder closes, after the first wait for them.
      await this.options.preferencesSettled();
      this.options.usage.endCapture("exit");
      this.options.usage.windowVisible(false);
      await this.options.checkpoint.settle();
   }

   async request(): Promise<void> {
      try {
         if (await this.exit()) app.quit();
      } catch (error) {
         this.restoreFade();
         this.options.window.reopen();
         this.options.notices.notice("AcroClip couldn't exit", true, "info", "background", { detail: errorMessage(error) });
      }
   }

   /** Quits without the exit flow, as when startup failed. */
   abandon(): void {
      this.quitting = true;
      app.quit();
   }

   readonly prepareUpdate = async (progress: (message: string) => void): Promise<boolean> => {
      if (!this.options.collections.pendingJobs.length) this.options.window.hide();
      if (!(await this.prepare({ update: true, progress }))) {
         this.restoreFade();
         this.options.window.reopen();
         return false;
      }
      this.options.window.hide();
      await this.settleRecords();
      // before-quit must not run the exit flow again while the installer waits for this process.
      this.quitting = true;
      return true;
   };

   readonly recoverUpdate = (): void => {
      this.quitting = false;
      this.options.session.reopen();
      this.options.window.reopen();
      if (this.options.autoCapture() && !this.options.session.active)
         void this.options.session.start({ quiet: true }).catch((error: unknown) => this.options.notices.captureError(error));
   };

   /** Resolves true once nothing is left to lose. Capture and changes stay refused from then on, unless the exit is cancelled or fails. */
   async prepare(options: PrepareOptions = {}): Promise<boolean> {
      if (this.exiting) return this.exiting;
      this.options.session.beginExit();
      const exiting = this.settle(options);
      this.exiting = exiting;
      try {
         const ready = await exiting;
         if (!ready && !this.quitting) this.options.session.reopen();
         return ready;
      } catch (error) {
         if (!this.quitting) this.options.session.reopen();
         throw error;
      } finally {
         this.exiting = null;
      }
   }

   private async settle(options: PrepareOptions): Promise<boolean> {
      const { session, saves, recorder, collections, log } = this.options;
      const update = options.update === true;
      const started = Date.now();
      const phase = (name: string) => {
         if (update) log(`update: exit ${name} at ${Date.now() - started} ms`);
      };
      await this.options.preferencesSettled();
      await session.settled();
      if (saves.merging) log("exit: waiting for clip merges to finish");
      await saves.mergesSettled();
      await collections.finishFileChanges();
      phase("settled files");
      const pendingSaves = recorder.status.pendingSaves;
      if (update && !collections.pendingJobs.length) {
         // Clip saves finish before the installer restarts, so no requested moment is lost.
         if (pendingSaves) options.progress?.(`Finishing ${pendingSaves === 1 ? "clip save" : `${pendingSaves} clip saves`}`);
         this.feedback(pendingSaves > 0);
         await recorder.close();
         await saves.mergesSettled();
         phase("closed the recorder");
         return true;
      }
      if (pendingSaves || collections.pendingJobs.length) {
         const decision = await pendingExitDecision(
            () => !!recorder.status.pendingSaves || collections.pendingJobs.length > 0,
            async (signal) =>
               (
                  await dialog.showMessageBox({
                     type: "question",
                     title: "Exit AcroClip",
                     message: unfinishedWork(pendingSaves, collections.pendingJobs.length),
                     detail: "Exiting now cancels them.",
                     buttons: ["Finish, then exit", "Exit now", "Keep open"],
                     defaultId: 0,
                     cancelId: 2,
                     signal,
                  })
               ).response
         );
         if (decision === 2) return false;
         if (decision === 1) {
            const unsaved = recorder.status.pendingSaves;
            if (unsaved) {
               const confirm = await dialog.showMessageBox({
                  type: "warning",
                  message: unsaved === 1 ? "Exit without this clip?" : "Exit without these clips?",
                  detail: unsaved === 1 ? "It hasn't finished saving." : "They haven't finished saving.",
                  buttons: ["Keep saving", "Discard and exit"],
                  defaultId: 1,
                  cancelId: 0,
               });
               if (confirm.response !== 1) return false;
            }
            for (const job of collections.pendingJobs) collections.runner.cancel(job.id);
            this.feedback(true);
            await recorder.close({ cancel: true });
            await collections.runner.settled();
         } else {
            options.progress?.("Finishing work");
            this.feedback(true);
            await recorder.stop();
            await recorder.close();
            await saves.mergesSettled();
            await collections.runner.settled();
         }
         phase("finished work");
         return true;
      }
      if (session.capturing) {
         // Nothing stops until the person answers, so a moment clipped while the question is open is still saved.
         session.reopen();
         const result = await dialog.showMessageBox({
            type: "question",
            message: "Stop capturing and exit?",
            detail: "Unsaved recent footage will be cleared.",
            buttons: ["Exit", "Keep capturing"],
            defaultId: 0,
            cancelId: 1,
         });
         if (result.response !== 0) return false;
         session.beginExit();
         await session.settled();
         await saves.mergesSettled();
         await collections.finishFileChanges();
         if (recorder.status.pendingSaves || collections.pendingJobs.length) return this.settle(options);
      }
      this.feedback(false);
      await recorder.close();
      return true;
   }

   /** Fades the window out while work finishes, or just hides it. */
   private feedback(work: boolean): void {
      const window = this.options.window.current;
      if (!window) return;
      if (work) void fadeForExit(window).then((restore) => (this.restoreFade = restore));
      else window.hide();
   }
}
