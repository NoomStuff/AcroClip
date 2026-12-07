import { describe, expect, it } from "vitest";
import { desktopGame, DesktopGameWatch } from "./desktop-game";
import type { GameCandidate } from "../shared/types";

const game = (patch: Partial<GameCandidate> = {}): GameCandidate => ({
   id: "window:1:0",
   name: "Demo",
   executable: "C:/Games/Demo/demo.exe",
   pid: 1,
   foreground: true,
   fullscreen: true,
   gameId: "123",
   gameName: "Demo",
   ...patch,
});
const left = { bounds: { x: 0, y: 0, width: 1920, height: 1080 } };
const right = { bounds: { x: 1920, y: 0, width: 2560, height: 1440 } };

describe("the game in a desktop capture", () => {
   it("credits a recognized fullscreen game in front on the captured screen", () => {
      const monitor = { left: 0, top: 0, right: 1920, bottom: 1080 };
      expect(desktopGame([game({ monitor })], left, 2)?.gameName).toBe("Demo");
      expect(desktopGame([game({ monitor })], right, 2)).toBeUndefined();
   });
});

describe("crediting a desktop clip to the game that filled it", () => {
   type Pick = { id: string };
   const demo: Pick = { id: "demo" },
      other: Pick = { id: "other" };
   /** One sample every 5 seconds, the way the app watches, from `from` up to but not including `to`. */
   const during = (game: Pick | undefined, from: number, to: number): [number, Pick | undefined][] => {
      const steps: [number, Pick | undefined][] = [];
      for (let second = from; second < to; second += 5) steps.push([second * 1000, game]);
      return steps;
   };
   const watch = (keepSeconds: number, ...parts: [number, Pick | undefined][][]) => {
      const result = new DesktopGameWatch<Pick>(keepSeconds * 1000);
      for (const [at, current] of parts.flat()) result.record(at, current);
      return result;
   };
   it("needs a majority, unless the game was in front when the clip was saved", () => {
      // 40 s of 120 s is a third.
      const log = watch(600, during(undefined, 0, 80), during(demo, 80, 120));
      expect(log.pick(0, 120_000, undefined)).toBeUndefined();
      expect(log.pick(0, 120_000, demo)).toBe(demo);
      // Another game in front at the press doesn't earn the lower bar for this one.
      expect(log.pick(0, 120_000, other)).toBeUndefined();
      // A game that held a tenth of the clip never does, even when it is in front at the end.
      const brief = watch(600, during(undefined, 0, 108), during(demo, 108, 120));
      expect(brief.pick(0, 120_000, demo)).toBeUndefined();
   });
   it("counts only the time it has watched, and treats a long silence as unknown", () => {
      // Watching began 90 s into a 120 s clip and saw Demo for all of it.
      expect(watch(600, during(demo, 90, 120)).pick(0, 120_000, undefined)).toBe(demo);
      // A single sample doesn't prove the game stayed up for the next minute.
      expect(watch(600, during(demo, 0, 5)).pick(0, 120_000, undefined)).toBeUndefined();
   });
   it("falls back to what is on screen when nothing was watched, and forgets on clear", () => {
      const log = new DesktopGameWatch<Pick>(600_000);
      expect(log.pick(0, 120_000, demo)).toBe(demo);
      expect(log.pick(0, 120_000, undefined)).toBeUndefined();
      log.record(0, demo);
      log.clear();
      expect(log.pick(0, 120_000, undefined)).toBeUndefined();
   });
});
