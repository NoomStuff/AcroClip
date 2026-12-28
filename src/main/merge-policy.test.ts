import { describe, expect, it } from "vitest";
import { footageWindow, mergeCandidate } from "./merge-policy";
import type { SavedFootage } from "./merge-policy";

const options = { mode: "merge" as const, clipSeconds: 60, previousUntouched: true };
const clip = (clipId: string, requestedAt: number, duration = 60, session = "session"): SavedFootage => ({
   clipId,
   session,
   ...footageWindow(requestedAt, 0, duration),
});

describe("merging overlapping saves", () => {
   it("extends the previous clip when the next save soon follows, and predicts its length", () => {
      expect(mergeCandidate(clip("a", 100_000), clip("b", 120_000), options)).toEqual({ merge: true, seconds: 80, added: 20 });
      expect(mergeCandidate(clip("a", 100_000), clip("b", 130_000), options)).toEqual({ merge: true, seconds: 90, added: 30 });
   });
   it("saves two moments further apart normally, even when their footage overlaps", () => {
      expect(mergeCandidate(clip("a", 100_000), clip("b", 155_000), options)).toMatchObject({ merge: false });
      expect(mergeCandidate(clip("a", 100_000), clip("b", 131_000), options)).toMatchObject({ merge: false });
      expect(mergeCandidate(clip("a", 100_000, 300), clip("b", 160_000, 300), { ...options, clipSeconds: 300 })).toEqual({
         merge: true,
         seconds: 360,
         added: 60,
      });
      expect(mergeCandidate(clip("a", 100_000, 300), clip("b", 161_000, 300), { ...options, clipSeconds: 300 })).toMatchObject({ merge: false });
      expect(mergeCandidate(clip("a", 100_000, 20), clip("b", 111_000, 20), { ...options, clipSeconds: 20 })).toMatchObject({ merge: false });
   });
   it("never merges across capture sessions, after use, or outside merge mode", () => {
      expect(mergeCandidate(clip("a", 100_000), clip("b", 120_000, 60, "other"), options)).toMatchObject({ merge: false });
      expect(mergeCandidate(clip("a", 100_000), clip("b", 120_000), { ...options, previousUntouched: false })).toMatchObject({ merge: false });
      expect(mergeCandidate(clip("a", 100_000), clip("b", 120_000), { ...options, mode: "keep" })).toMatchObject({ merge: false });
      expect(mergeCandidate(clip("a", 100_000), clip("b", 120_000), { ...options, mode: "trim" })).toMatchObject({ merge: false });
      expect(mergeCandidate(undefined, clip("b", 120_000), options)).toMatchObject({ merge: false });
      expect(mergeCandidate(clip("a", 100_000, 60, ""), clip("b", 120_000, 60, ""), options)).toMatchObject({ merge: false });
   });
   it("never extends a clip with footage of another size", () => {
      const sized = (id: string, at: number, size: string) => ({ ...clip(id, at), size });
      expect(mergeCandidate(sized("a", 100_000, "640x360"), sized("b", 120_000, "1920x1080"), options)).toMatchObject({ merge: false });
      expect(mergeCandidate(sized("a", 100_000, "640x360"), sized("b", 120_000, "640x360"), options)).toMatchObject({ merge: true });
   });
   it("accounts for footage that ended before the save request", () => {
      expect(footageWindow(10_000, 0.5, 4)).toEqual({ start: 5_500, end: 9_500 });
   });
});
