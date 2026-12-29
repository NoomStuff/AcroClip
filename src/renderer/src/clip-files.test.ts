import { describe, expect, it } from "vitest";
import type { Clip, Shareable } from "../../shared/types";
import { clipFiles, copyLabel, defaultClipFile, partLabel, readyToSend } from "./clip-files";

/** Master and four sources. */
const tracks = Array.from({ length: 5 }, (_, index) => ({ index: index + 1, title: `Track ${index}`, codec: "aac" }));

const shareable = (path: string, targetMB: number, part?: Shareable["part"]): Shareable => ({
   id: path,
   path,
   relativePath: path,
   size: targetMB * 900_000,
   targetMB,
   createdAt: 0,
   ...(part ? { part } : {}),
});
const clip = (size: number, shareables: Shareable[] = [], missing = false) =>
   ({ path: "clip.mp4", size, duration: 30, shareables, ...(missing ? { originalMissing: true } : {}) }) as Clip;

describe("clip files", () => {
   it("only has a file ready when it's the size asked for or the clip is that small", () => {
      expect(readyToSend(clip(80_000_000), 20)).toBeUndefined();
      expect(readyToSend(clip(15_000_000), 20)?.path).toBe("clip.mp4");
      expect(readyToSend(clip(80_000_000, [shareable("small.mp4", 10), shareable("big.mp4", 20)]), 10)?.path).toBe("small.mp4");
      expect(readyToSend(clip(80_000_000, [shareable("small.mp4", 10)], true), 20)?.path).toBe("small.mp4");
   });

   it("numbers shareables only when there are several", () => {
      const names = (...shareables: Shareable[]) => clipFiles(clip(80_000_000, shareables)).shareables.map((file) => file.name);
      expect(names(shareable("one.mp4", 10))).toEqual(["Shareable"]);
      expect(names(shareable("one.mp4", 10), shareable("two.mp4", 20))).toEqual(["Shareable 1", "Shareable 2"]);
   });

   it("names the copy after the file it copies", () => {
      const small = clip(15_000_000);
      const shared = clip(80_000_000, [shareable("small.mp4", 20)]);
      expect(copyLabel(small, readyToSend(small, 20)!)).toBe("Copy clip");
      expect(copyLabel(shared, readyToSend(shared, 20)!)).toBe("Copy shareable");
   });

   it("never passes a part off as the whole clip", () => {
      const part = shareable("part.mp4", 20, { start: 3, end: 10 });
      expect(readyToSend(clip(80_000_000, [part]), 20)).toBeUndefined();
      expect(defaultClipFile(clip(80_000_000, [shareable("whole.mp4", 20), part]))?.path).toBe("whole.mp4");
      expect(defaultClipFile(clip(80_000_000, [part]))?.path).toBe("clip.mp4");
   });

   it("places a part in the trimmed clip, and gives its length once a trim cut into it", () => {
      const untrimmed = { path: "", duration: 60, start: 10, end: 40 };
      expect(partLabel({ duration: 30, tracks, untrimmed }, { start: 15, end: 22 })).toBe("0:05 to 0:12");
      expect(partLabel({ duration: 30, tracks, untrimmed }, { start: 5, end: 12 })).toBe("0:07 long");
   });

   it("names the sources a shareable leaves out", () => {
      const source = (index: number, title: string) => ({ index, title });
      const label = (start: number, end: number, ...without: { index: number; title: string }[]) =>
         partLabel({ duration: 30, tracks }, { start, end, without });
      expect(label(0, 30, source(3, "Microphone"))).toBe("without Microphone");
      expect(label(5, 12, source(3, "Microphone"), source(4, "Discord"))).toBe("0:05 to 0:12 without Microphone and Discord");
      expect(label(0, 30, source(2, "Game"), source(3, "Microphone"), source(4, "Discord"))).toBe("without 3 sources");
      expect(label(5, 12, ...[2, 3, 4, 5].map((index) => source(index, `${index}`)))).toBe("0:05 to 0:12 without audio");
   });
});
