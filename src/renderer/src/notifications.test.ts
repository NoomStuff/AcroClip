import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobChipItem } from "./job-chips";
import { clearNotification, dismiss, getSnapshot, minimize, notify, resetNotifications, restoreDismissed } from "./notifications";
import { useTasks } from "./tasks";

const titles = () => getSnapshot().entries.map((entry) => entry.title);
const phases = () => getSnapshot().entries.map((entry) => entry.phase);
const minimizeAll = () => {
   for (const entry of getSnapshot().entries) minimize(entry.id);
};
const results = () => {
   let shown: readonly JobChipItem[] = [];
   renderToStaticMarkup(
      createElement(() => {
         shown = useTasks();
         return null;
      })
   );
   return shown;
};

describe("notifications", () => {
   beforeEach(() => {
      vi.useFakeTimers();
      resetNotifications();
   });
   afterEach(() => {
      vi.runAllTimers();
      vi.useRealTimers();
   });

   it("keeps lost footage up until it's dismissed and lets other errors expire", () => {
      notify({ message: "Export failed", tone: "error", toast: false });
      notify({ message: "Couldn't save clip", tone: "error", toast: false, key: "save" });
      vi.advanceTimersByTime(24 * 60 * 60_000);
      expect(titles()).toEqual(["Couldn't save clip"]);
      resetNotifications();
   });

   it("leaves a chip for a minute when nothing later resolves the error", () => {
      notify({ message: "A tag with that name already exists", tone: "error" });
      minimizeAll();
      vi.advanceTimersByTime(59_000);
      expect(phases()).toEqual(["chip"]);
      vi.advanceTimersByTime(1_000);
      expect(titles()).toEqual([]);
   });

   it("removes a chip once the action it's about works", () => {
      notify({ message: "The trim failed", tone: "error", key: "trim:1", keep: true });
      minimizeAll();
      vi.advanceTimersByTime(10_000);
      clearNotification("trim:1");
      expect(titles()).toEqual([]);
   });

   it.each([true, false])("shows a failure both processes report once (keyed first: %s)", (keyedFirst) => {
      const plain = { message: "The trim failed", tone: "error" } as const;
      const keyed = { ...plain, key: "trim:1", keep: true };
      for (const input of keyedFirst ? [keyed, plain] : [plain, keyed]) notify(input);
      expect(titles()).toEqual(["The trim failed"]);
      expect(getSnapshot().entries[0]).toMatchObject({ key: "trim:1", keep: true });
   });

   it("says what worked in the status bar, one result at a time", () => {
      notify({ message: "Copied clip", tone: "success" });
      notify({ message: "Thumbnail set.", tone: "success" });
      expect(titles()).toEqual([]);
      expect(results().map((item) => item.label)).toEqual(["Thumbnail set"]);
   });

   it("brings dismissed problems back one step at a time", () => {
      for (const message of ["First", "Second", "Third"]) notify({ message, tone: "error" });
      const [third, second, first] = getSnapshot().entries.map((entry) => entry.id);
      dismiss(first!);
      dismiss(second!, third!);
      expect(results()).toEqual([]);
      restoreDismissed();
      expect(titles()).toEqual(["Third", "Second"]);
      expect(phases()).toEqual(["chip", "chip"]);
      restoreDismissed();
      expect(getSnapshot().entries[0]).toMatchObject({ title: "First", phase: "toast" });
      expect(restoreDismissed()).toBe(false);
   });

   it("can't bring a dismissed problem back after a few seconds", () => {
      notify({ message: "The trim failed", tone: "error" });
      dismiss(getSnapshot().entries[0]!.id);
      vi.advanceTimersByTime(6_000);
      expect(restoreDismissed()).toBe(false);
   });

   it("doesn't bring back a dismissed problem that got solved", () => {
      notify({ message: "The trim failed", tone: "error", key: "trim:1" });
      dismiss(getSnapshot().entries[0]!.id);
      clearNotification("trim:1");
      expect(restoreDismissed()).toBe(false);
   });
});
