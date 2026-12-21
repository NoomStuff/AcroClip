import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { clearTask, finishTask, runTask, startTask, taskHoldMs, useTasks } from "./tasks";

let shown: string[] = [];
const read = () => {
   shown = [];
   renderToStaticMarkup(
      createElement(() => {
         shown = useTasks().map((task) => `${task.key}:${task.state}`);
         return null;
      })
   );
   return shown;
};

describe("tasks", () => {
   beforeEach(() => vi.useFakeTimers());
   afterEach(() => {
      clearTask("settings");
      vi.useRealTimers();
   });

   it("holds a finished task while its outcome shows, then drops it", () => {
      startTask("settings", "Saving settings", "Settings saved");
      expect(read()).toEqual(["settings:active"]);
      finishTask("settings", "Saving settings", "Settings saved");
      expect(read()).toEqual(["settings:done"]);
      vi.advanceTimersByTime(taskHoldMs);
      expect(read()).toEqual([]);
   });

   it("keeps a task that starts again while its last outcome shows", () => {
      finishTask("settings", "Saving settings", "Settings saved");
      startTask("settings", "Saving settings", "Settings saved");
      vi.advanceTimersByTime(taskHoldMs);
      expect(read()).toEqual(["settings:active"]);
   });

   it("drops a task that fails and passes the error on", async () => {
      await expect(runTask("settings", "Saving settings", "Settings saved", () => Promise.reject(new Error("No space")))).rejects.toThrow("No space");
      expect(read()).toEqual([]);
   });
});
