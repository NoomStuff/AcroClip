import { afterEach, expect, it, vi } from "vitest";
import { ActivityTracker, BACKGROUND_AFTER_MS } from "./activity";

afterEach(() => {
   vi.useRealTimers();
});

it("forgets a pending slowdown when focus returns first", () => {
   vi.useFakeTimers();
   const changes: boolean[] = [];
   const tracker = new ActivityTracker((background) => changes.push(background));
   tracker.update({ visible: true, focused: false, fullscreen: false });
   vi.advanceTimersByTime(5000);
   tracker.update({ visible: true, focused: true, fullscreen: false });
   vi.advanceTimersByTime(BACKGROUND_AFTER_MS);
   expect(changes).toEqual([]);
});
