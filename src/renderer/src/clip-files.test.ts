import { describe, expect, it } from "vitest";
import type { Clip, Shareable } from "../../shared/types";
import { defaultClipFile, partLabel, readyToSend } from "./clip-files";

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

   it("never passes a part off as the whole clip", () => {
      const part = shareable("part.mp4", 20, { start: 3, end: 10 });
      expect(readyToSend(clip(80_000_000, [part]), 20)).toBeUndefined();
      expect(defaultClipFile(clip(80_000_000, [shareable("whole.mp4", 20), part]))?.path).toBe("whole.mp4");
      expect(defaultClipFile(clip(80_000_000, [part]))?.path).toBe("clip.mp4");
   });

   it("places a part in the trimmed clip, and gives its length once a trim cut into it", () => {
      const untrimmed = { path: "", duration: 60, start: 10, end: 40 };
      expect(partLabel({ duration: 30, untrimmed }, { start: 15, end: 22 })).toBe("0:05 to 0:12");
      expect(partLabel({ duration: 30, untrimmed }, { start: 5, end: 12 })).toBe("0:07 long");
   });
});
