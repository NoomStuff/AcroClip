import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaultPreferences, stoppedRecorder } from "../shared/defaults";
import { statsEventSchema } from "../shared/stats-log";
import type { StatsEventInput } from "../shared/stats-log";
import type { ApplicationArtwork, CaptureSource, RecorderState } from "../shared/types";
import { UsageTracking } from "./usage-tracking";

beforeEach(() => void vi.useFakeTimers({ now: 1_000_000 }));
afterEach(() => void vi.useRealTimers());

function tracking() {
   const recorded: StatsEventInput[] = [];
   const shown: { application: ApplicationArtwork | undefined } = { application: undefined };
   const usage = new UsageTracking({
      stats: { record: (event) => void recorded.push(statsEventSchema.parse(event)) },
      sources: () => [{ id: "screen:1:0", kind: "screen", name: "Screen 1", thumbnail: "" } satisfies CaptureSource],
      preferences: () => ({ ...defaultPreferences, collection: "" }),
      primaryDisplayId: () => "",
      capturableApplications: () => Promise.resolve([]),
      recordedApplication: () => undefined,
      shownApplication: () => shown.application,
      ended: () => undefined,
   });
   const state = (value: Partial<RecorderState>) =>
      usage.captureState({ ...stoppedRecorder, sourceKind: "screen", sourceId: "screen:1:0", sourceName: "Screen 1", startedAt: 1_000_000, ...value });
   const seconds = (value: number) => vi.advanceTimersByTime(value * 1000);
   return { usage, shown, state, seconds, recorded };
}

it("credits a captured desktop's time to the game in front of it", () => {
   const { usage, shown, state, seconds, recorded } = tracking();
   state({ state: "recording" });
   seconds(60);
   shown.application = { id: "game", icon: "", name: "Deadlock" };
   usage.shownChanged();
   seconds(600);
   state({ state: "recording" });
   seconds(300);
   shown.application = undefined;
   usage.shownChanged();
   seconds(40);
   state({ state: "stopped" });
   expect(recorded).toHaveLength(1);
   expect(recorded[0]).toMatchObject({
      seconds: 1000,
      played: [
         { source: "Desktop", screen: "Screen 1", seconds: 100 },
         { application: "game", source: "Deadlock", screen: "Screen 1", seconds: 900 },
      ],
   });
});

it("credits nothing while capture waits, and starts over with each session", () => {
   const { state, seconds, recorded } = tracking();
   state({ state: "recording" });
   seconds(30);
   state({ state: "waiting" });
   seconds(500);
   state({ state: "recording" });
   seconds(20);
   state({ state: "stopped" });
   state({ state: "recording" });
   seconds(5);
   state({ state: "stopped" });
   expect(recorded.map((event) => (event.type === "capture" ? event.played?.map((share) => share.seconds) : null))).toEqual([[50], [5]]);
});
