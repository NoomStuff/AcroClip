import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { keyframeBefore } from "./keyframes";

const box = (type: string, ...payload: Buffer[]) => {
   const header = Buffer.alloc(8);
   header.writeUInt32BE(8 + payload.reduce((total, part) => total + part.length, 0));
   header.write(type, 4, "latin1");
   return Buffer.concat([header, ...payload]);
};
const words = (...values: number[]) => {
   const data = Buffer.alloc(values.length * 4);
   values.forEach((value, index) => data.writeInt32BE(value, index * 4));
   return data;
};
const table = (type: string, ...entries: number[][]) => box(type, words(0, entries.length, ...entries.flat()));
const track = (handler: string, edits: number[][], ...samples: Buffer[]) =>
   box(
      "trak",
      box("edts", table("elst", ...edits)),
      box(
         "mdia",
         box("mdhd", words(0, 0, 0, 1000, 6000, 0)),
         box("hdlr", words(0, 0), Buffer.from(handler)),
         box("minf", box("hdlr", words(0, 0), Buffer.from("url ")), box("stbl", ...samples))
      )
   );

describe("keyframeBefore", () => {
   const directory = mkdtemp(join(tmpdir(), "acroclip-keyframes-"));
   afterAll(async () => rm(await directory, { recursive: true, force: true }));
   const at = async (bytes: Buffer, seconds: number) => {
      const file = join(await directory, "clip.mp4");
      await writeFile(file, bytes);
      return keyframeBefore(file, seconds);
   };
   const sound = track("soun", [[6000, 0, 65536]], table("stts", [60, 100]));
   // Ten frames a second and then five, shown 200 ms after they decode, which the edit takes off again.
   const picture = [table("stts", [30, 100], [15, 200]), table("ctts", [20, 200], [25, 300]), table("stss", [1], [11], [21], [36])];
   const clip = box("moov", sound, track("vide", [[6000, 200, 65536]], ...picture));

   it("finds the last keyframe in the video track", async () => {
      expect(await at(clip, 0.5)).toBe(0);
      expect(await at(clip, 1)).toBe(1);
      expect(await at(clip, 1.99)).toBe(1);
   });

   it("follows changes in frame rate and frame order", async () => {
      expect(await at(clip, 2.2)).toBe(2.1);
      expect(await at(clip, 6)).toBe(4.1);
   });

   it("takes any time when every frame is a keyframe", async () => {
      expect(await at(box("moov", track("vide", [], table("stts", [60, 100]))), 2.34)).toBe(2.34);
   });

   it("gives up on other and damaged files", async () => {
      expect(await at(Buffer.from("not a video at all"), 1)).toBeNull();
      expect(await at(box("moov", sound), 1)).toBeNull();
      expect(await at(box("moov", track("vide", [], table("stts", [60, 100]), box("stss", words(0, 900, 1)))), 1)).toBeNull();
      expect(await keyframeBefore(join(await directory, "missing.mp4"), 1).catch(() => null)).toBeNull();
   });
});
