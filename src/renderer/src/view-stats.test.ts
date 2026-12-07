import { describe, expect, it } from "vitest";
import { startWatch, watchSeek, watchTick } from "./view-stats";

const play = (session: ReturnType<typeof startWatch>, from: number, to: number, step = 0.25) => {
   for (let time = from; time <= to + 1e-9; time += step) watchTick(session, Math.round(time * 100) / 100);
};

describe("watch sessions", () => {
   it("counts a rewatched moment twice without crediting skipped time", () => {
      const session = startWatch("a", 32);
      play(session, 0, 10);
      watchSeek(session);
      play(session, 4, 6);
      expect(session.seconds).toBeCloseTo(12, 1);
      expect(session.watched.slice(4, 7)).toEqual([2, 2, 2]);
      expect(session.watched[20]).toBe(0);
      expect(session.completed).toBe(false);
   });
});
