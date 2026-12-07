import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getSnapshot, notify, resetNotifications } from "./notifications";

const entries = () => getSnapshot().entries;

describe("notifications", () => {
   beforeEach(() => resetNotifications());
   afterEach(() => vi.useRealTimers());

   it("keeps errors until dismissed", () => {
      vi.useFakeTimers();
      notify({ message: "Export failed", tone: "error", toast: false });
      vi.advanceTimersByTime(60 * 60_000);
      expect(entries().map((entry) => entry.title)).toEqual(["Export failed"]);
   });
});
