import { describe, expect, it } from "vitest";
import type { StatsEvent } from "../../shared/stats-log";
import { summarizeStats } from "../../shared/stats-summary";
import type { Clip } from "../../shared/types";
import { clipperTraits, statsInsights } from "./stats-insights";

const at = (day: number, hour: number, minute = 0) => new Date(2026, 5, day, hour, minute).getTime();
const save = (time: number, clipId: string): StatsEvent => ({
   v: 1,
   at: time,
   type: "save",
   clipId,
   seconds: 30,
   outcome: "saved",
   application: "game",
   source: "Game",
});
const clip = (id: string, overrides: Partial<Clip> = {}): Clip => ({
   id,
   path: `/c/${id}.mp4`,
   relativePath: `Game/${id}.mp4`,
   name: id,
   source: "Game",
   size: 1e6,
   duration: 30,
   width: 2560,
   height: 1440,
   frameRate: 59.94,
   createdAt: at(1, 12),
   thumbnail: "",
   playbackUrl: "",
   tracks: [],
   categories: [],
   shareables: [],
   ...overrides,
});

describe("stats insights", () => {
   it("reads records and metadata a single counter can't answer", () => {
      const events = [save(at(1, 23), "a"), save(at(1, 23, 1), "b"), save(at(1, 23, 9), "c"), save(at(6, 1), "d"), save(at(7, 0), "e")];
      const summary = summarizeStats(events, [clip("a", { categories: ["t"] }), clip("b"), clip("c", { relativePath: "c.mp4" })], { now: at(8, 12) });
      expect(summary.records).toEqual({ bestDay: { date: "2026-06-01", moments: 3 }, quickestFollowUpSeconds: 60, longestBreakDays: 4 });
      expect(summary.library.resolutions).toEqual([{ height: 1440, clips: 3 }]);
      expect(summary.library.frameRates).toEqual([{ fps: 60, clips: 3 }]);
      expect(summary.library.folders).toEqual([
         { folder: "Game", clips: 2 },
         { folder: "", clips: 1 },
      ]);

      expect(clipperTraits(summary).map((trait) => trait.id)).toEqual(["night"]);
      const insights = statsInsights(summary, { tag: (id) => (id === "t" ? "Aces" : undefined), setting: () => undefined });
      const value = (id: string) => insights.find((insight) => insight.id === id)?.value;
      expect(value("format")).toBe("1440p60");
      expect(value("tag")).toBe("Aces");
      expect(value("folder")).toBe("Game");
      expect(value("follow-up")).toBe("1m");
      expect(value("break")).toBe("4 days");
   });

   it("says nothing about style before a handful of saves", () => {
      expect(clipperTraits(summarizeStats([save(at(1, 23), "a")], [], { now: at(2, 0) }))).toEqual([]);
   });
});
