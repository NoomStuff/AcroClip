import { describe, expect, it } from "vitest";
import { moveTrimEdge, trims } from "./trim-range";

describe("trim range", () => {
   it("never lets the handles cross or close the gap below the minimum", () => {
      expect(moveTrimEdge({ start: 2, end: 8 }, "start", 9, 10, 0.5)).toEqual({ start: 7.5, end: 8 });
      expect(moveTrimEdge({ start: 2, end: 8 }, "end", 1, 10, 0.5)).toEqual({ start: 2, end: 2.5 });
   });
   it("treats handles within half a frame of the ends as untouched", () => {
      expect(trims({ start: 0, end: 10 }, 10, 60)).toBe(false);
      expect(trims({ start: 0.005, end: 9.995 }, 10, 60)).toBe(false);
      expect(trims({ start: 0.02, end: 10 }, 10, 60)).toBe(true);
      expect(trims({ start: 0, end: 9.9 }, 10, 60)).toBe(true);
   });
});
