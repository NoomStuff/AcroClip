import { expect, it } from "vitest";
import type { Clip } from "../../shared/types";
import { dateBucket, sessionPeriods } from "./library-groups";

const at = (day: number, hour: number, minute = 0, month = 11, year = 2026) => new Date(year, month, day, hour, minute).getTime();
const now = new Date(2026, 11, 21, 23);
const named = (clips: readonly Clip[]) => {
   const sessions = sessionPeriods(clips, now, "en-GB");
   return clips.map(({ id }) => sessions.get(id)!.label);
};
/** Clips that don't know their session. */
const older = (...times: number[]) => named(times.map((createdAt) => ({ id: String(createdAt), createdAt }) as Clip));
/** Clips that are each from a recording session of their own. */
const labels = (...times: number[]) =>
   named(times.map((createdAt) => ({ id: String(createdAt), createdAt, capture: { mode: "auto", session: createdAt } }) as Clip));

it("keeps a night past midnight in one session, named after the day it started", () => {
   expect(older(at(19, 22, 30), at(20, 1, 10))).toEqual(["Saturday", "Saturday"]);
});

it("names sessions by day, and adds the part of the day or the time only when a day has more", () => {
   expect(labels(at(21, 20), at(20, 15), at(20, 21), at(2, 20), at(4, 20, 0, 10))).toEqual([
      "Today",
      "Yesterday afternoon",
      "Yesterday evening",
      "2 Dec",
      "4 Nov",
   ]);
   expect(labels(at(21, 9), at(21, 18))).toEqual(["This morning", "This evening"]);
   expect(labels(at(20, 12), at(20, 17))).toEqual(["Yesterday, 12:00", "Yesterday, 17:00"]);
   expect(labels(at(2, 20), at(2, 14))).toEqual(["2 Dec, 20:00", "2 Dec, 14:00"]);
});

it("groups sessions from before last month by month", () => {
   expect(older(at(1, 20, 0, 10), at(31, 23, 0, 9), at(1, 1, 0, 10), at(3, 20, 0, 9), at(4, 20, 0, 10, 2025))).toEqual([
      "1 Nov",
      "October",
      "October",
      "October",
      "November 2025",
   ]);
});

it("counts a session started after midnight as the night before", () => {
   expect(labels(at(21, 1), at(20, 2), at(19, 20))).toEqual(["Last night", "Saturday night", "Saturday evening"]);
   expect(labels(at(3, 1))).toEqual(["3 Dec"]);
   const late = at(22, 0, 30);
   const sessions = sessionPeriods([{ id: "late", createdAt: late } as Clip], new Date(2026, 11, 22, 1), "en-GB");
   expect(sessions.get("late")!.label).toBe("Tonight");
});

it("names dates in plain words, down to months", () => {
   const name = (time: number) => dateBucket(time, now, "en-GB").label;
   expect([at(21, 1), at(20, 1), at(18, 1), at(2, 1), at(30, 1, 0, 10), at(3, 1, 0, 9), at(3, 1, 0, 9, 2025)].map(name)).toEqual([
      "Today",
      "Yesterday",
      "Friday",
      "Earlier this month",
      "Last month",
      "October",
      "October 2025",
   ]);
});
