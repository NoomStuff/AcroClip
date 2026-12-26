import { describe, expect, it } from "vitest";
import { bestStreak, killTimes, scoreFrame, showsSiege } from "./siege-kills";

type Line = { top: number; amount: number; label: number };
const kill = (top: number): Line => ({ top, amount: 18, label: 11 });
const { width, height } = scoreFrame;
const bar = 29;

function picture(lines: readonly Line[]): Uint8Array {
   const plane = width * height;
   const frame = new Uint8Array(plane * 3).fill(60, 0, plane).fill(128, plane);
   const paint = (x: number, y: number, color: [number, number, number]) => color.forEach((value, index) => (frame[plane * index + y * width + x] = value));
   const text = (length: number, from: number, rows: number) => {
      for (let offset = 2; offset <= length; offset++)
         if (offset % 6 !== 1 && offset % 6 !== 0) for (let y = from; y < from + rows; y++) paint(bar - offset, y, [230, 128, 128]);
   };
   for (const { top, amount, label } of lines) {
      for (let y = top; y < top + 17; y++) paint(bar, y, [97, 207, 88]);
      text(amount, top + 4, 4);
      text(label, top + 13, 2);
   }
   return frame;
}
const shown = (lines: readonly Line[], frames: number) => Array.from({ length: frames }, () => picture(lines));

describe("Siege kills", () => {
   it("counts a kill once for as long as its line stays up, and again when a second one stacks above it", () => {
      expect(killTimes([...shown([], 5), ...shown([kill(49)], 5), ...shown([kill(30), kill(49)], 5), ...shown([], 5)], 2.5)).toEqual([2, 4]);
   });
   it("ignores score lines for anything other than a kill", () => {
      expect(killTimes(shown([{ top: 49, amount: 12, label: 24 }], 5))).toEqual([]);
      expect(killTimes(shown([{ top: 49, amount: 18, label: 24 }], 5))).toEqual([]);
   });
   it("picks the longest streak, and the last of equal ones", () => {
      expect(bestStreak([])).toBeNull();
      expect(bestStreak([10, 14, 90])).toBe(10);
      expect(bestStreak([10, 90, 100])).toBe(90);
      expect(bestStreak([10, 90])).toBe(90);
   });
   it("only searches widescreen Siege clips", () => {
      const clip = { source: "Tom Clancy's Rainbow Six® Siege", relativePath: "a.mp4", duration: 120, width: 1920, height: 1080 };
      expect(showsSiege(clip)).toBe(true);
      expect(showsSiege({ ...clip, source: "Minecraft" })).toBe(false);
      expect(showsSiege({ ...clip, source: "Unknown", relativePath: "RainbowSix/a.mp4" })).toBe(true);
      expect(showsSiege({ ...clip, width: 1440 })).toBe(false);
      expect(showsSiege({ ...clip, duration: 3600 })).toBe(false);
   });
});
