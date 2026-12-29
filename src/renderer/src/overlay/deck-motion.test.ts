import { expect, it, vi } from "vitest";
import { createDeckMotion } from "./deck-motion";

function deck(count = 5, still = false) {
   let pending: FrameRequestCallback | undefined;
   let time = 0;
   let front = 0;
   const at: Record<string, number> = {};
   const place = (names: string[]) =>
      motion.place({ depths: new Map(names.map((name, index) => [name, index - front])), newer: front, older: names.length - 1 - front });
   const names = ["a", "b", "c", "d", "e"].slice(0, count);
   const turn = vi.fn((by: 1 | -1) => {
      front += by;
      place(names);
   });
   const motion = createDeckMotion(
      (key, depth) => (at[key] = depth),
      turn,
      { request: (callback) => ((pending = callback), 1), cancel: () => (pending = undefined) },
      () => still
   );
   place(names);
   const frames = (amount: number) =>
      Array.from({ length: amount }, () => {
         const callback = pending;
         pending = undefined;
         callback?.((time += 1000 / 60));
         return at[names[front]!]!;
      });
   return { motion, at, turn, frames, place, names, idle: () => !pending, now: (ms = 8) => (time += ms) };
}

it("springs to the next clip, and keeps its speed when another step comes on the way", () => {
   const { turn, frames, at, idle } = deck();
   turn(1);
   const [first, second] = frames(3);
   expect(first).toBeLessThan(1);
   expect(second).toBeLessThan(first!);
   const speed = second! - frames(1)[0]!;
   const before = at["c"]!;
   turn(1);
   expect(at["c"]).toBe(before);
   expect(before - frames(1)[0]!).toBeGreaterThan(speed * 0.5);
   frames(90);
   expect(at).toMatchObject({ a: -2, b: -1, c: 0, d: 1 });
   expect(idle()).toBe(true);
});
it("gives at its ends and comes back, however often it's bumped", () => {
   const { motion, frames, at } = deck();
   motion.bump(-1);
   const once = Math.max(...frames(60));
   expect(once).toBeGreaterThan(0.08);
   expect(once).toBeLessThan(0.3);
   expect(at["a"]).toBe(0);
   let furthest = 0;
   for (let index = 0; index < 40; index++) {
      motion.bump(-1);
      furthest = Math.max(furthest, ...frames(2));
   }
   expect(furthest).toBeLessThan(0.7);
});
it("follows a swipe, and settles on the closest clip", () => {
   const { motion, turn, frames, at, now } = deck();
   motion.pull(0.1, now());
   expect(at["a"]).toBeCloseTo(-0.1);
   for (let index = 0; index < 5; index++) motion.pull(0.1, now(80));
   expect(turn).toHaveBeenCalledExactlyOnceWith(1);
   expect(at["b"]).toBeCloseTo(0.4);
   motion.release();
   frames(90);
   expect(at["b"]).toBe(0);
   for (let index = 0; index < 200; index++) motion.pull(-0.1, now());
   expect(at["a"]).toBeLessThan(0.51);
   motion.release();
   frames(90);
   expect(at["a"]).toBe(0);
});
it("carries a flick on to the next clip, but not a slow nudge", () => {
   const { motion, turn, now } = deck();
   for (let index = 0; index < 3; index++) motion.pull(0.08, now(80));
   motion.release();
   expect(turn).not.toHaveBeenCalled();
   for (let index = 0; index < 3; index++) motion.pull(0.08, now());
   motion.release();
   expect(turn).toHaveBeenCalledExactlyOnceWith(1);
});
it("drops a new clip in front of the others, which move back", () => {
   const { place, names, at, frames } = deck(3);
   place(["new", ...names]);
   expect(at).toMatchObject({ new: -1, a: 0, b: 1 });
   frames(90);
   expect(at).toMatchObject({ new: 0, a: 1, b: 2 });
});
it("jumps instead of moving with reduced motion, and still turns on a swipe", () => {
   const { motion, turn, at, idle, now } = deck(5, true);
   motion.bump(-1);
   expect(at["a"]).toBe(0);
   for (let index = 0; index < 6; index++) motion.pull(0.1, now());
   expect(turn).toHaveBeenCalledOnce();
   expect(at["b"]).toBe(0);
   expect(idle()).toBe(true);
});
