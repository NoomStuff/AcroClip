import { expect, it } from "vitest";
import { previewRange } from "./preview-range";

const spike = (at: number) => Array.from({ length: 240 }, (_, index) => (Math.abs(index / 239 - at) < 0.02 ? 1 : 0.2));

it("loops five seconds before and after the loudest moment", () => {
   const { start, end } = previewRange(60, spike(0.5));
   expect(start).toBeCloseTo(25, 0);
   expect(end - start).toBe(10);
});

it("stays inside the clip", () => {
   expect(previewRange(60, spike(0))).toEqual({ start: 0, end: 10 });
   expect(previewRange(60, spike(1))).toEqual({ start: 50, end: 60 });
   expect(previewRange(6, spike(0.5))).toEqual({ start: 0, end: 6 });
});

it("loops the end when nothing stands out or the sound isn't measured yet", () => {
   expect(previewRange(60, [])).toEqual({ start: 50, end: 60 });
   expect(previewRange(60, Array<number>(240).fill(0.5))).toEqual({ start: 50, end: 60 });
});
