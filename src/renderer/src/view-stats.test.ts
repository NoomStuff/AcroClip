import { describe, expect, it } from "vitest";
import { startWatch, takeWatched, watchSeek, watchTick } from "./view-stats";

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

   it("reports a view in parts that add up to the whole", () => {
      const session = startWatch("a", 32);
      play(session, 0, 10);
      const first = takeWatched(session)!;
      expect(takeWatched(session)).toBeNull();
      play(session, 10.25, 20);
      const second = takeWatched(session)!;
      expect(first.seconds + second.seconds).toBeCloseTo(20, 1);
      expect(first.watched.map((count, index) => count + second.watched[index]!).slice(0, 21)).toEqual(Array(21).fill(1));
   });

   it("leaves the replay graph alone when playback started at a picked moment", () => {
      const session = startWatch("a", 32);
      session.guided = true;
      play(session, 8, 16);
      expect(takeWatched(session)).toMatchObject({ seconds: 8, watched: Array(32).fill(0) });
   });
});
