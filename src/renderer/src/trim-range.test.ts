import { describe, expect, it } from "vitest";
import { moveTrimEdge, trimChanged, trimNotice } from "./trim-range";

describe("trim range", () => {
   it("never lets the handles cross or close the gap below the minimum", () => {
      expect(moveTrimEdge({ start: 2, end: 8 }, "start", 9, 10, 0.5)).toEqual({ start: 7.5, end: 8 });
      expect(moveTrimEdge({ start: 2, end: 8 }, "end", 1, 10, 0.5)).toEqual({ start: 2, end: 2.5 });
   });
   it("treats handles within half a frame of the current trim as untouched", () => {
      const whole = { start: 0, end: 10 };
      expect(trimChanged({ start: 0, end: 10 }, whole, 60)).toBe(false);
      expect(trimChanged({ start: 0.005, end: 9.995 }, whole, 60)).toBe(false);
      expect(trimChanged({ start: 0.02, end: 10 }, whole, 60)).toBe(true);
      expect(trimChanged({ start: 0, end: 9.9 }, whole, 60)).toBe(true);
      // Dragging a trimmed clip's handles back out to the full recording is a change: it restores the clip.
      expect(trimChanged({ start: 0, end: 30 }, { start: 4, end: 12 }, 60)).toBe(true);
      expect(trimChanged({ start: 4.004, end: 12 }, { start: 4, end: 12 }, 60)).toBe(false);
   });
   it("says when a trim restored the clip or had to keep extra footage", () => {
      expect(trimNotice({ clipId: "a", restored: true, extended: 0, start: 0 }, "replace")).toBe("Restored the full clip.");
      expect(trimNotice({ clipId: "a", restored: false, extended: 0.01, start: 0 }, "replace")).toBe("Clip trimmed.");
      expect(trimNotice({ clipId: "a", restored: false, extended: 1.25, start: 0 }, "copy")).toMatch(/^Trimmed copy saved\. It runs 1\.3s longer/);
   });
});
