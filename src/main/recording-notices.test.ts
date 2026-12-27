import { expect, it } from "vitest";
import { stoppedRecorder } from "../shared/defaults";
import { PAUSE_AFTER_MS, RecordingNotices, SCREEN_RETURNS_MS, type CaptureMode, type RecordingNotice } from "./recording-notices";
import type { RecorderState } from "../shared/types";

function fixture() {
   const notices: RecordingNotice[] = [];
   let clock = 0;
   const feedback = new RecordingNotices(
      (notice) => notices.push(notice),
      () => clock,
      () => false
   );
   const state = (changes: Partial<RecorderState>) => feedback.state({ ...stoppedRecorder, ...changes });
   const after = (ms: number, changes: Partial<RecorderState>) => {
      clock += ms;
      state(changes);
   };
   const start = (source: string, mode: CaptureMode = "app", quiet = false) => feedback.starting(source, { mode, quiet });
   return { notices, feedback, state, after, start };
}
const capturing = { state: "recording", availableSeconds: 1, sourceKind: "app", sourceName: "HASTE" } as const;
const lostApp = { state: "waiting", sourceKind: "app", sourceName: "HASTE", message: "Waiting for the app" } as const;

it("still reports a failed quiet start", () => {
   const { feedback, notices, start } = fixture();
   start("HASTE", "app", true);
   feedback.startFailed("Microphone permission denied");
   expect(notices).toEqual([{ kind: "critical-error", message: "Couldn't start capture", detail: "Microphone permission denied", error: true }]);
});

it("treats a crash while paused as a stopped capture, not a failed start", () => {
   const { notices, after, start } = fixture();
   start("HASTE");
   after(0, capturing);
   after(PAUSE_AFTER_MS, lostApp);
   after(PAUSE_AFTER_MS, { state: "error", message: "Encoder disconnected" });
   expect(notices.at(-1)).toMatchObject({ kind: "critical-error", message: "Capture stopped unexpectedly" });
});

it("reports crashes once, separately from successful stops, and permits a retry", () => {
   const { feedback, notices, state, start } = fixture();
   start("HASTE");
   state(capturing);
   state({ state: "error", message: "Encoder disconnected" });
   state({ state: "error", message: "Encoder disconnected" });
   state({ state: "stopped" });
   feedback.startFailed("The recording helper exited during this action");
   expect(notices.at(-1)).toEqual({ kind: "critical-error", message: "Capture stopped unexpectedly", detail: "Encoder disconnected", error: true });
   expect(notices.filter((notice) => notice.error)).toHaveLength(1);
   expect(feedback.handledError("Encoder disconnected")).toBe(true);
   expect(feedback.handledError("The recording helper exited during this action")).toBe(true);
   start("Screen 1");
   state(capturing);
   expect(notices.at(-1)?.kind).toBe("recording-started");
   expect(feedback.handledError("Encoder disconnected")).toBe(false);
});

it("treats an unrequested stop as a failure", () => {
   const { notices, state, start } = fixture();
   start("HASTE");
   state(capturing);
   state({ state: "stopped" });
   expect(notices.at(-1)?.kind).toBe("critical-error");
});

it("keeps watching capture after a rejected stop", () => {
   const { feedback, notices, state, start } = fixture();
   start("HASTE");
   state(capturing);
   feedback.stoppingRequested();
   feedback.stopFailed();
   state({ state: "error", message: "Encoder failed" });
   expect(notices.at(-1)?.kind).toBe("critical-error");
});

it("reports a source switch until the new source has footage", () => {
   const { feedback, notices, state, start } = fixture();
   start("HASTE");
   state(capturing);
   const before = notices.length;
   feedback.switching("screen");
   expect(feedback.restartKind).toBe("source");
   feedback.switched();
   state({ state: "waiting", sourceKind: "screen", sourceName: "Desktop", message: "Waiting for video from the source" });
   expect(feedback.restartKind).toBe("source");
   state({ ...capturing, sourceKind: "screen", sourceName: "Desktop" });
   expect(feedback.restartKind).toBeUndefined();
   expect(notices.slice(before).some((notice) => notice.kind === "recording-paused")).toBe(false);
});

const screen = { state: "recording", availableSeconds: 1, sourceKind: "screen", sourceName: "Desktop" } as const;
const lostScreen = { state: "waiting", sourceKind: "screen", sourceName: "Desktop", message: "Waiting for the screen" } as const;

it("warns about a lost screen, but only pauses for a lost app", () => {
   const app = fixture();
   app.start("HASTE");
   app.after(0, capturing);
   app.after(0, lostApp);
   app.after(PAUSE_AFTER_MS, lostApp);
   expect(app.notices.at(-1)?.kind).toBe("recording-paused");
   const { notices, after, start } = fixture();
   start("Screen", "screen");
   after(0, screen);
   after(0, lostScreen);
   after(PAUSE_AFTER_MS, lostScreen);
   expect(notices.at(-1)?.kind).toBe("screen-lost");
   after(1000, screen);
   expect(notices.at(-1)).toMatchObject({ kind: "screen-back", detail: "The screen is back" });
});

it("gives the screen time to return after a permission prompt", () => {
   const { notices, after, start } = fixture();
   start("Screen", "screen");
   after(0, screen);
   const before = notices.length;
   after(1000, { ...lostScreen, desktopCovered: true });
   after(1000, lostScreen);
   after(SCREEN_RETURNS_MS - 2000, lostScreen);
   expect(notices).toHaveLength(before);
   after(2000, lostScreen);
   expect(notices.at(-1)?.kind).toBe("screen-lost");
});
