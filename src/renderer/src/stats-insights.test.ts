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
   source: "Deadlock",
});
const saveFrom = (time: number, clipId: string, application: string, source: string): StatsEvent => ({
   v: 1,
   at: time,
   type: "save",
   clipId,
   seconds: 30,
   outcome: "saved",
   application,
   source,
});
const clip = (id: string, overrides: Partial<Clip> = {}): Clip => ({
   id,
   path: `/c/${id}.mp4`,
   relativePath: `Game/${id}.mp4`,
   name: id,
   source: "Deadlock",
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
      expect(summary.week[1]![23]).toBe(3);

      expect(clipperTraits(summary).map((trait) => trait.id)).toEqual(["night"]);
      const insights = statsInsights(summary);
      const value = (id: string) => insights.find((insight) => insight.id === id)?.value;
      expect(value("best-day")).toBe("3 clips");
   });

   it("counts each saved clip once, by the furthest it got", () => {
      const events: StatsEvent[] = [
         ...["a", "b", "c", "d", "e"].map((id, index) => save(at(1, 12, index), id)),
         { v: 1, at: at(2, 12), type: "view", clipId: "b", seconds: 30, duration: 30, watched: [], completed: true },
         { v: 1, at: at(2, 12), type: "view", clipId: "c", seconds: 30, duration: 30, watched: [], completed: true },
         { v: 1, at: at(2, 13), type: "copy", clipId: "c", file: "clip", method: "drag" },
         { v: 1, at: at(2, 13), type: "copy", clipId: "d", file: "clip", method: "drag" },
         { v: 1, at: at(3, 12), type: "action", action: "trim", clipId: "a" },
         { v: 1, at: at(3, 12), type: "delete", clipId: "d", scope: "clip", clipCreatedAt: at(1, 12, 3), duration: 30, watched: true },
      ];
      const summary = summarizeStats(events, [clip("a"), clip("b"), clip("c"), clip("e", { watched: true })], { now: at(4, 12) });
      expect(summary.fates).toEqual({ deleted: 1, shared: 1, edited: 1, watched: 2, untouched: 0 });
   });

   it("keeps monitors and unnamed sources out of the games", () => {
      const desktop = (time: number, clipId: string, screen?: string): StatsEvent => ({
         v: 1,
         at: time,
         type: "save",
         clipId,
         seconds: 30,
         outcome: "saved",
         source: "Desktop",
         ...(screen ? { screen } : {}),
      });
      const events: StatsEvent[] = [
         save(at(1, 12), "a"),
         desktop(at(1, 13), "b", "Screen 1"),
         desktop(at(1, 14), "c", "Screen 2"),
         desktop(at(1, 15), "d", "Screen 2"),
         { v: 1, at: at(1, 16), type: "save", clipId: "e", seconds: 30, outcome: "saved", source: "Unknown" },
         desktop(at(1, 17), "f"),
      ];
      // A save from before the log named screens counts toward the monitor in use now.
      const summary = summarizeStats(events, [], { now: at(2, 12), assume: { auto: false, screen: "Screen 1" } });
      expect(summary.applications.map((entry) => entry.name)).toEqual(["Deadlock"]);
      expect(summary.screens.map((entry) => [entry.name, entry.moments])).toEqual([
         ["Screen 1", 2],
         ["Screen 2", 2],
      ]);
   });

   it("counts a game's older ids and names as the one the library uses now", () => {
      const events: StatsEvent[] = [
         saveFrom(at(1, 12), "a", "old-path", "REPO"),
         saveFrom(at(1, 13), "gone", "older-path", "R.E.P.O."),
         { v: 1, at: at(1, 14), type: "capture", startedAt: at(1, 11), seconds: 3600, application: "old-path", source: "REPO" },
         saveFrom(at(2, 12), "b", "catalog", "R.E.P.O."),
      ];
      const clips = [
         clip("a", { applicationId: "catalog", source: "R.E.P.O." }),
         clip("b", { applicationId: "catalog", source: "R.E.P.O." }),
         clip("c", { applicationId: "added-by-hand", source: "R.E.P.O." }),
      ];
      const summary = summarizeStats(events, clips, { now: at(3, 12) });
      expect(summary.applications.map((entry) => [entry.key, entry.name, entry.moments, entry.captureSeconds])).toEqual([["catalog", "R.E.P.O.", 3, 3600]]);
      expect(summary.library.applications.map((entry) => [entry.key, entry.clips])).toEqual([["catalog", 3]]);
      expect(summary.days.flatMap((entry) => Object.keys(entry.games))).toEqual(["R.E.P.O.", "R.E.P.O."]);
   });

   it("credits capture time to the games on screen instead of the session's last source", () => {
      const session = { v: 1 as const, type: "capture" as const, startedAt: at(1, 10), seconds: 7200, source: "Desktop", screen: "Screen 1" };
      const times = (events: StatsEvent[]) => {
         const summary = summarizeStats(events, [], { now: at(2, 12) });
         return [...summary.applications, ...summary.screens].map((entry) => [entry.name, entry.captureSeconds]);
      };
      const played = [
         { application: "game", source: "Deadlock", screen: "Screen 1", seconds: 5000 },
         { source: "Desktop", screen: "Screen 1", seconds: 2200 },
      ];
      const saved = saveFrom(at(1, 11), "a", "game", "Deadlock");
      expect(times([saved, { ...session, at: at(1, 12), played }])).toEqual([
         ["Deadlock", 5000],
         ["Screen 1", 2200],
      ]);
      // Older sessions have no split, so the 15 minutes on both sides of a save count toward its game.
      expect(times([saved, { ...session, at: at(1, 12) }])).toEqual([
         ["Deadlock", 1800],
         ["Screen 1", 5400],
      ]);
   });

   it("counts a view from 5 seconds, and joins playback less than 15 minutes apart", () => {
      const view = (minute: number, seconds: number, clipId = "a", duration = 30): StatsEvent => ({
         v: 1,
         at: at(2, 12, minute),
         type: "view",
         clipId,
         seconds,
         duration,
         watched: [1, 1],
         completed: false,
      });
      const watching = (events: StatsEvent[], clips = [clip("a")]) => summarizeStats(events, clips, { now: at(3, 12) }).watching;
      expect(watching([view(0, 4)])).toMatchObject({ views: 0, seconds: 4, clipsViewed: 0, topClips: [] });
      expect(watching([view(0, 4), view(10, 4), view(20, 30)]).views).toBe(1);
      expect(watching([view(0, 30), view(16, 30)]).views).toBe(2);
      expect(watching([view(0, 2, "a", 4)]).views).toBe(1);
      // The first view is from before a trim cut the clip to 30 seconds, so only the second says where it's replayed.
      const trimmed = watching([view(0, 60, "a", 90), view(30, 30)]);
      expect(trimmed.views).toBe(2);
      expect(trimmed.topClips[0]!.heat.slice(0, 3)).toEqual([1, 1, 0]);
   });

   it("counts only the footage an extension adds", () => {
      const extension = (minute: number, added?: number): StatsEvent => ({
         ...(save(at(1, 12, minute), "b") as Extract<StatsEvent, { type: "save" }>),
         outcome: "extended",
         into: "a",
         seconds: 90,
         ...(added === undefined ? {} : { added }),
      });
      const saved = (extended: StatsEvent) => summarizeStats([save(at(1, 12), "a"), extended], [], { now: at(2, 12) }).saves;
      expect(saved(extension(1, 20))).toMatchObject({ savedSeconds: 50, averageClipSeconds: 50 });
      // Older extensions didn't log it, so it's the time since the save before.
      expect(saved(extension(1)).savedSeconds).toBe(90);
   });

   it("says nothing about style before a handful of saves", () => {
      expect(clipperTraits(summarizeStats([save(at(1, 23), "a")], [], { now: at(2, 0) }))).toEqual([]);
   });
});
