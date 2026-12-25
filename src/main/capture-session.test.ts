import { describe, expect, it, vi } from "vitest";
import type { RecorderState } from "../shared/types";
import { stoppedRecorder } from "../shared/defaults";
import { CaptureSession, exitSaveRefusal, exitStartRefusal, restartSaveRefusal, startSaveRefusal, type CaptureSessionOptions } from "./capture-session";

interface Deferred {
   promise: Promise<void>;
   resolve: () => void;
   reject: (error: Error) => void;
}
function deferred(): Deferred {
   let resolve = () => {};
   let reject: (error: Error) => void = () => {};
   const promise = new Promise<void>((done, fail) => {
      resolve = done;
      reject = fail;
   });
   return { promise, resolve, reject };
}
const settle = () => new Promise<void>((done) => setTimeout(done, 0));

function harness(overrides: Partial<CaptureSessionOptions> = {}) {
   let status: RecorderState = { ...stoppedRecorder, supported: true };
   const launches: Deferred[] = [];
   const halts: Deferred[] = [];
   const notices = {
      startFailed: vi.fn(),
      stoppingRequested: vi.fn(),
      stopFailed: vi.fn(),
      restartKind: undefined as "capture" | "source" | undefined,
      startingDetail: undefined as string | undefined,
   };
   const announce = vi.fn();
   const checkpoints: Array<() => void> = [];
   const session = new CaptureSession({
      status: () => status,
      notices,
      refusal: () => undefined,
      announce,
      launch: (checkpoint) => {
         checkpoints.push(checkpoint);
         const run = deferred();
         launches.push(run);
         return run.promise;
      },
      halt: () => {
         const run = deferred();
         halts.push(run);
         return run.promise;
      },
      changed: () => undefined,
      ...overrides,
   });
   const recorder = (state: RecorderState["state"]) => {
      status = { ...status, state };
   };
   /** Starts capture and lets the recorder report recording. */
   const running = async () => {
      const started = session.start();
      launches.at(-1)?.resolve();
      await started;
      recorder("recording");
   };
   return { session, notices, announce, launches, halts, checkpoints, recorder, running };
}

describe("CaptureSession", () => {
   it("shows starting until the recorder reports, then captures", async () => {
      const { session, launches, recorder, announce } = harness();
      const started = session.start({ quiet: true });
      expect(announce).toHaveBeenCalledWith({ quiet: true });
      expect(session.current().name).toBe("starting");
      expect(session.view().state).toBe("starting");
      expect(session.active).toBe(true);
      launches[0]?.resolve();
      await started;
      expect(session.current().name).toBe("idle");
      recorder("recording");
      expect(session.capturing).toBe(true);
      expect(session.view().state).toBe("recording");
   });

   it("refuses a second start, a start during exit, and an outside refusal", async () => {
      const { session, running } = harness();
      await running();
      await expect(session.start()).rejects.toThrow("Capture is already running.");
      const exiting = harness();
      exiting.session.beginExit();
      await expect(exiting.session.start()).rejects.toThrow(exitStartRefusal);
      const refused = harness({ refusal: () => "Finish setup before capturing." });
      await expect(refused.session.start()).rejects.toThrow("Finish setup before capturing.");
   });

   it("reports a failed start and returns to idle", async () => {
      const { session, launches, notices } = harness();
      const started = session.start();
      launches[0]?.reject(new Error("No screen"));
      await expect(started).rejects.toThrow("No screen");
      expect(notices.startFailed).toHaveBeenCalledWith("No screen");
      expect(session.current().name).toBe("idle");
   });

   it("refuses a start that reaches the recorder after exit began", async () => {
      const { session, launches, checkpoints } = harness();
      const started = session.start();
      session.beginExit();
      expect(() => checkpoints[0]?.()).toThrow(exitStartRefusal);
      launches[0]?.reject(new Error(exitStartRefusal));
      await expect(started).rejects.toThrow(exitStartRefusal);
   });

   it("lets a stop during a start finish the start first, and stays starting meanwhile", async () => {
      const { session, launches, halts, notices } = harness();
      const started = session.start();
      const stopped = session.stop();
      expect(notices.stoppingRequested).toHaveBeenCalledWith(false);
      expect(session.view().state).toBe("starting");
      await settle();
      expect(halts).toHaveLength(0);
      launches[0]?.resolve();
      await started;
      await settle();
      expect(session.starting).toBe(false);
      expect(halts).toHaveLength(1);
      halts[0]?.resolve();
      await stopped;
      expect(session.current().name).toBe("idle");
   });

   it("halts once for repeated stops, and a start waits for the stop", async () => {
      const { session, halts, launches, recorder, running } = harness();
      await running();
      const first = session.stop();
      const second = session.stop();
      await settle();
      expect(halts).toHaveLength(1);
      const restarted = session.start();
      recorder("stopped");
      await settle();
      halts[0]?.resolve();
      await Promise.all([first, second]);
      await settle();
      expect(launches).toHaveLength(2);
      launches[1]?.resolve();
      await restarted;
   });

   it("reports a failed stop", async () => {
      const { session, halts, notices, running } = harness();
      await running();
      const stopped = session.stop();
      await settle();
      halts[0]?.reject(new Error("Recorder busy"));
      await expect(stopped).rejects.toThrow("Recorder busy");
      expect(notices.stopFailed).toHaveBeenCalled();
      expect(session.current().name).toBe("idle");
   });

   it("restarts capture quietly once settings apply", async () => {
      const { session, halts, launches, notices, recorder, announce, running } = harness();
      await running();
      const restarting = session.beginRestart();
      await settle();
      expect(notices.stoppingRequested).toHaveBeenCalledWith(true);
      recorder("stopped");
      await settle();
      halts[0]?.resolve();
      await restarting;
      expect(session.view()).toMatchObject({ state: "starting", restarting: "capture" });
      expect(session.active).toBe(true);
      session.finishRestart();
      expect(announce).toHaveBeenLastCalledWith({ quiet: true, restart: true });
      expect(session.restarting).toBe(true);
      launches[1]?.resolve();
      await settle();
      recorder("recording");
      expect(session.restarting).toBe(false);
      expect(session.capturing).toBe(true);
   });

   it("keeps capture stopped when stopped during a restart, and resumes when started again", async () => {
      const { session, halts, launches, notices, recorder, running } = harness();
      await running();
      const restarting = session.beginRestart();
      recorder("stopped");
      await settle();
      halts[0]?.resolve();
      await restarting;
      await session.stop();
      expect(notices.stoppingRequested).toHaveBeenLastCalledWith(false);
      expect(session.view().restarting).toBeUndefined();
      expect(session.view().state).toBe("stopped");
      session.finishRestart();
      expect(launches).toHaveLength(1);

      await running();
      const again = session.beginRestart();
      recorder("stopped");
      await settle();
      halts[1]?.resolve();
      await again;
      await session.stop();
      await session.start();
      expect(notices.stoppingRequested).toHaveBeenLastCalledWith(true);
      session.finishRestart();
      expect(launches).toHaveLength(3);
   });

   it("doesn't restart a capture the person is stopping", async () => {
      const { session, halts, running } = harness();
      await running();
      const stopped = session.stop();
      const restarting = session.beginRestart();
      await settle();
      halts[0]?.resolve();
      await Promise.all([stopped, restarting]);
      expect(halts).toHaveLength(1);
      expect(session.current().name).toBe("idle");
   });

   it("holds a restart during an undecided exit, and resumes only if the exit is cancelled", async () => {
      const { session, halts, launches, recorder, running } = harness();
      await running();
      const restarting = session.beginRestart();
      recorder("stopped");
      await settle();
      halts[0]?.resolve();
      await restarting;
      session.beginExit();
      session.finishRestart();
      expect(launches).toHaveLength(1);
      session.reopen();
      expect(launches).toHaveLength(2);

      const exiting = harness();
      await exiting.running();
      const held = exiting.session.beginRestart();
      exiting.recorder("stopped");
      await settle();
      exiting.halts[0]?.resolve();
      await held;
      exiting.session.beginExit();
      exiting.session.finishRestart();
      expect(exiting.launches).toHaveLength(1);
   });

   it("allows saves only while capturing, and explains a start, restart or exit", async () => {
      const { session, launches, halts, recorder } = harness();
      expect(session.saveCheck()).toEqual({ kind: "off" });
      const started = session.start();
      expect(session.saveCheck()).toEqual({ kind: "refused", message: startSaveRefusal });
      launches[0]?.resolve();
      await started;
      recorder("recording");
      expect(session.saveCheck()).toEqual({ kind: "allowed" });
      const restarting = session.beginRestart();
      recorder("stopped");
      await settle();
      halts[0]?.resolve();
      await restarting;
      expect(session.saveCheck()).toEqual({ kind: "refused", message: restartSaveRefusal });
      session.finishRestart();
      expect(session.saveCheck()).toEqual({ kind: "refused", message: restartSaveRefusal });
      session.beginExit();
      expect(session.saveCheck()).toEqual({ kind: "refused", message: exitSaveRefusal });
   });

   it("passes the recording notices' restart and starting detail through", () => {
      const { session, notices } = harness();
      notices.restartKind = "source";
      notices.startingDetail = "Waiting for game";
      expect(session.view()).toMatchObject({ restarting: "source", startingDetail: "Waiting for game" });
   });
});
