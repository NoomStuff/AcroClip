import { describe, expect, it } from "vitest";
import { flingFrames, release, settleFrames } from "./throw";

const rest = { x: 0, y: 0 };
const across = (frame: Keyframe) => parseFloat(String(frame["translate"]));

describe("throwing a notification", () => {
   it.each([
      { hand: { x: -30, y: 0 }, speed: { x: -0.6, y: 0.1 }, aim: "left", why: "a flick left" },
      { hand: { x: 12, y: 0 }, speed: { x: 0.6, y: 0 }, aim: "right", why: "a flick right" },
      { hand: { x: -139, y: 0 }, speed: rest, aim: null, why: "a drag that stops short" },
      { hand: { x: -140, y: 0 }, speed: rest, aim: "left", why: "a long slow drag left" },
      { hand: { x: 56, y: 0 }, speed: rest, aim: "right", why: "a slow drag right" },
      { hand: { x: -200, y: 0 }, speed: { x: 0.6, y: 0 }, aim: null, why: "a flick back to where it was" },
      { hand: { x: -20, y: 90 }, speed: { x: -0.4, y: 2 }, aim: null, why: "a flick mostly downwards" },
   ])("reads $why as $aim", ({ hand, speed, aim }) => expect(release(hand, speed)).toBe(aim));

   it("leaves the hand at its own speed, whichever way it goes", () => {
      const from = { x: -40, y: 0, tilt: -3 };
      const speed = { x: -1.2, y: 0 };
      for (const frames of [settleFrames(from, speed), flingFrames(from, speed)]) {
         expect(across(frames[0]!)).toBe(from.x);
         expect((across(frames[1]!) - from.x) / (1000 / 60)).toBeCloseTo(speed.x, 0);
      }
   });

   it("comes to rest in place without a jump", () => {
      const frames = settleFrames({ x: 90, y: -30, tilt: 0 }, { x: 3, y: 1 });
      expect(Math.abs(across(frames.at(-2)!))).toBeLessThan(0.3);
      expect(across(frames.at(-1)!)).toBe(0);
   });
});
