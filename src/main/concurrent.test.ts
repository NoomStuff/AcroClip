import { afterEach, describe, expect, it, vi } from "vitest";
import { mapConcurrent } from "./concurrent";

afterEach(() => vi.useRealTimers());

describe("bounded filesystem reads", () => {
   it("keeps input order when reads finish out of order and limits outstanding work", async () => {
      vi.useFakeTimers();
      let active = 0,
         maximum = 0;
      const result = mapConcurrent([30, 10, 5, 2, 1], 2, async (delay, index) => {
         maximum = Math.max(maximum, ++active);
         await new Promise((resolve) => setTimeout(resolve, delay));
         active--;
         return index;
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(await result).toEqual([0, 1, 2, 3, 4]);
      expect(maximum).toBe(2);
   });
   it("waits for other reads to finish before returning an error", async () => {
      vi.useFakeTimers();
      let completed = false;
      const pending = mapConcurrent([0, 1], 2, async (index) => {
         if (!index) throw new Error("Disconnected volume");
         await new Promise((resolve) => setTimeout(resolve, 10));
         completed = true;
      });
      const rejected = expect(pending).rejects.toThrow("Disconnected volume");
      await vi.advanceTimersByTimeAsync(10);
      await rejected;
      expect(completed).toBe(true);
   });
});
