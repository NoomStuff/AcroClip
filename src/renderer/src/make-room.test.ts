import { describe, expect, it } from "vitest";
import type { Clip } from "../../shared/types";
import { roomGroups } from "./make-room";

const now = Date.UTC(2026, 11, 24);
const clip = (daysOld: number, size: number, extra: Partial<Clip> = {}) =>
   ({ id: String(Math.random()), createdAt: now - daysOld * 86_400_000, size, shareables: [], ...extra }) as unknown as Clip;

describe("free up space", () => {
   it("counts old unwatched and sent clips, and leaves recent ones alone", () => {
      const groups = roomGroups([clip(40, 10, { watched: false }), clip(2, 10, { watched: false }), clip(50, 20, { watched: true, shared: true })], now);
      expect(groups.map(({ id, count, bytes }) => [id, count, bytes])).toEqual([
         ["unwatched", 1, 10],
         ["sent", 1, 20],
      ]);
   });

   it("estimates untrimmed recordings by length, and skips the shareables of a missing clip", () => {
      const untrimmed = { path: "", duration: 60, start: 0, end: 15 };
      const shareables = [{ size: 5 }] as Clip["shareables"];
      const [leftovers] = roomGroups([clip(1, 100, { watched: true, untrimmed }), clip(1, 0, { watched: true, originalMissing: true, shareables })], now);
      expect(leftovers).toMatchObject({ id: "leftovers", count: 1, bytes: 400 });
   });
});
