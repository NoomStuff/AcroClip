import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearNotification, expire, getSnapshot, notify, resetNotifications } from "./notifications";

const titles = () => getSnapshot().entries.map((entry) => entry.title);
const expireToasts = () => {
   for (const entry of getSnapshot().entries) expire(entry.id);
};

describe("notifications", () => {
   beforeEach(() => {
      vi.useFakeTimers();
      resetNotifications();
   });
   afterEach(() => vi.useRealTimers());

   it("keeps lost footage up until it's dismissed and lets other errors expire", () => {
      notify({ message: "Export failed", tone: "error", toast: false });
      notify({ message: "Couldn't save clip", tone: "error", toast: false, key: "save" });
      vi.advanceTimersByTime(24 * 60 * 60_000);
      expect(titles()).toEqual(["Couldn't save clip"]);
   });

   it("leaves no pill behind for an error nothing later resolves", () => {
      notify({ message: "A tag with that name already exists", tone: "error" });
      expireToasts();
      expect(titles()).toEqual([]);
   });

   it("removes a pill once the action it's about works", () => {
      notify({ message: "The trim failed", tone: "error", key: "trim:1", chip: true });
      expireToasts();
      expect(titles()).toEqual(["The trim failed"]);
      vi.advanceTimersByTime(10_000);
      clearNotification("trim:1");
      expect(titles()).toEqual([]);
   });

   it.each([true, false])("shows a failure both processes report once, as a pill (keyed first: %s)", (keyedFirst) => {
      const plain = { message: "The trim failed", tone: "error" } as const;
      const keyed = { ...plain, key: "trim:1", chip: true };
      for (const input of keyedFirst ? [keyed, plain] : [plain, keyed]) notify(input);
      expireToasts();
      expect(titles()).toEqual(["The trim failed"]);
      expect(getSnapshot().entries[0]?.key).toBe("trim:1");
   });
});
