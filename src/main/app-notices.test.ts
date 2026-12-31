import { describe, expect, it, vi } from "vitest";
import { defaultPreferences, stoppedRecorder } from "../shared/defaults";
import type { AppEvent, CaptureSource } from "../shared/types";
import { AppNotices, chosenBannerTarget } from "./app-notices";
import type { BannerTarget, Feedback } from "./feedback";
import type { MainWindow } from "./main-window";
import { startSaveRefusal } from "./capture-session";
import { SaveRefused } from "./save-failure";

vi.mock("electron", () => ({ app: { isPackaged: false, getAppPath: () => "" }, nativeImage: {}, Notification: class {} }));

const second = { x: -1920, y: 0, width: 1920, height: 1080 };
const chosen = { ...defaultPreferences, sourceKind: "screen" as const, sourceId: "screen:1:0", sourceScreen: "-1920,0,1920,1080" };
const listed = [{ id: "screen:1:0", name: "Screen 2", kind: "screen", thumbnail: "", bounds: second }] as CaptureSource[];

function setup(away = false, screens: { capture?: () => BannerTarget | undefined; idle?: BannerTarget } = {}) {
   const show = vi.fn<Feedback["show"]>();
   const sent: AppEvent[] = [];
   const feedback = { show } as unknown as Feedback;
   const notices = new AppNotices({
      feedback,
      window: { shown: true, focused: false, send: (event: AppEvent) => sent.push(event) } as unknown as MainWindow,
      preferences: () => defaultPreferences,
      sounds: true,
      clips: () => [],
      recorderErrored: () => false,
      away: () => away,
      captureTarget: () => screens.capture?.(),
      idleTarget: () => screens.idle,
      recordedIcon: () => undefined,
      chosenApplicationClosed: () => false,
      log: () => undefined,
   });
   return { notices, show, feedback };
}
async function loseScreen(away: boolean) {
   vi.useFakeTimers();
   const { notices, show } = setup(away);
   notices.recording.starting("Screen", { mode: "screen", quiet: true });
   notices.recording.state({ ...stoppedRecorder, state: "recording", availableSeconds: 5, sourceKind: "screen", sourceName: "Desktop" });
   const lost = { ...stoppedRecorder, state: "waiting", sourceKind: "screen", sourceName: "Desktop", message: "Waiting for the screen" } as const;
   notices.recording.state(lost);
   vi.advanceTimersByTime(3000);
   notices.recording.state(lost);
   vi.useRealTimers();
   await vi.waitFor(() => expect(show).toHaveBeenCalled());
   return show.mock.calls[0]!;
}

describe("where banners go before the recorder has a source", () => {
   it("uses the saved place of the chosen screen before screens are listed", () => {
      expect(chosenBannerTarget(chosen, [], "win32")).toEqual({ bounds: second });
      expect(chosenBannerTarget({ ...chosen, sourceId: "screen:9:0" }, listed, "win32")).toEqual({ bounds: second });
   });
   it("uses the fallback screen in Auto, and nothing without one", () => {
      expect(chosenBannerTarget({ ...chosen, sourceKind: "auto", desktopFallback: true }, listed, "win32")).toEqual({ bounds: second });
      expect(chosenBannerTarget({ ...chosen, sourceKind: "auto", desktopFallback: false }, listed, "win32")).toBeUndefined();
   });
   it("names the output on Wayland and ignores a place that was never saved", () => {
      expect(chosenBannerTarget({ ...chosen, sourceId: "screen:DP-1", sourceScreen: "" }, [], "linux")).toEqual({ output: "DP-1" });
      expect(chosenBannerTarget({ ...chosen, sourceScreen: "" }, [], "win32")).toBeUndefined();
   });
});

describe("where banners go while nothing is captured", () => {
   const captured: BannerTarget = { window: "42" };
   const idle: BannerTarget = { bounds: second };

   it("uses the screen chosen for capture, without moving the menu over a game there", () => {
      const { notices, feedback } = setup(false, { idle });
      expect(feedback.locate()).toEqual(idle);
      expect(notices.capturedScreen()).toBeUndefined();
   });
   it("stays on the captured screen for a moment after a stop", () => {
      vi.useFakeTimers();
      let capture: BannerTarget | undefined = captured;
      const { feedback } = setup(false, { capture: () => capture, idle });
      expect(feedback.locate()).toEqual(captured);
      capture = undefined;
      vi.advanceTimersByTime(9_000);
      expect(feedback.locate()).toEqual(captured);
      vi.advanceTimersByTime(2_000);
      expect(feedback.locate()).toEqual(idle);
      vi.useRealTimers();
   });
});

describe("warnings", () => {
   it("says why a save was refused, with a sound", async () => {
      const { notices, show } = setup();
      notices.captureError(new SaveRefused(startSaveRefusal));
      await vi.waitFor(() => expect(show).toHaveBeenCalledOnce());
      const [message, error, , details] = show.mock.calls[0]!;
      expect([message, error]).toEqual(["Capture is still starting", false]);
      expect(details).toMatchObject({ detail: "Save again once it's running.", recordingStatus: "warning", lingers: true });
      expect(details?.sound).toContain("critical-error.wav");
   });
   it("warns with a sound when the screen is lost, unless nobody is there", async () => {
      const [message, , , details] = await loseScreen(false);
      expect(message).toBe("Can't capture the screen");
      expect(details).toMatchObject({ recordingStatus: "warning", lingers: true });
      expect(details?.sound).toBeDefined();
      const [, , , quiet] = await loseScreen(true);
      expect(quiet?.sound).toBeUndefined();
      expect(quiet?.recordingStatus).toBe("warning");
   });
   it("titles an error with what happened instead of a generic line", async () => {
      const { notices, show } = setup();
      notices.notice("Save clip has no key. Set one in your desktop's shortcut settings.", true);
      await vi.waitFor(() => expect(show).toHaveBeenCalledOnce());
      expect(show.mock.calls[0]![3]).toMatchObject({ errorTitle: "Save clip has no key", detail: "Set one in your desktop's shortcut settings." });
   });
   it("keeps the title and detail of an error that has both", async () => {
      const { notices, show } = setup();
      notices.notice("Couldn't make shareable", true, "info", "background", { detail: "The disk is full." });
      await vi.waitFor(() => expect(show).toHaveBeenCalledOnce());
      expect(show.mock.calls[0]![3]).toMatchObject({ errorTitle: "Couldn't make shareable", detail: "The disk is full.", recordingStatus: "error" });
   });
});
