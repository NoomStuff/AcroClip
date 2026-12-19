import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readMediaHeader } from "./media-header";
import { Metadata, reduceRational } from "./media-header-shared";

describe("av_reduce", () => {
   it("matches libavutil for Matroska default durations and MP4 sample tables", () => {
      expect(reduceRational(1000000000n, 16666666n, 30000n)).toEqual([60n, 1n]);
      expect(reduceRational(1000000000n, 33366666n, 30000n)).toEqual([30000n, 1001n]);
      expect(reduceRational(1000000000n, 33333333n, 30000n)).toEqual([30n, 1n]);
      expect(reduceRational(90000n * 395n, 1185000n, 0x7fffffffn)).toEqual([30n, 1n]);
      expect(reduceRational(30000n * 36n, 36036n, 0x7fffffffn)).toEqual([30000n, 1001n]);
   });
});

describe("container metadata keys", () => {
   it("follow av_dict_set, where keys match case-insensitively and the newest spelling wins", () => {
      const tags = new Metadata();
      tags.set("handler_name", "SoundHandler");
      tags.set("HANDLER_NAME", "Other", true);
      expect(tags.streamTags()).toEqual({ handler_name: "SoundHandler" });
      tags.set("Title", "Game");
      tags.set("HANDLER_NAME", "Replaced");
      expect(tags.streamTags()).toBeUndefined();
      tags.set("title", "Voice");
      expect(tags.streamTags()).toEqual({ title: "Voice" });
      tags.set("TITLE", undefined);
      expect(tags.streamTags()).toBeUndefined();
   });
});

describe("files the header reader leaves to ffprobe", () => {
   const directory = mkdtemp(join(tmpdir(), "acroclip-header-"));
   afterAll(async () => rm(await directory, { recursive: true, force: true }));
   const box = (type: string, payload: Buffer, size = 8 + payload.length) => {
      const header = Buffer.alloc(8);
      header.writeUInt32BE(size);
      header.write(type, 4, "latin1");
      return Buffer.concat([header, payload]);
   };

   it.each([
      ["an empty file", Buffer.alloc(0)],
      ["random bytes", Buffer.from(Array.from({ length: 4096 }, (_, index) => (index * 7919) % 251))],
      ["an MP4 without a movie box", Buffer.concat([box("ftyp", Buffer.from("isom\0\0\0\0isom")), box("mdat", Buffer.alloc(64))])],
      ["a movie box past the end", Buffer.concat([box("ftyp", Buffer.from("isom\0\0\0\0isom")), box("moov", Buffer.alloc(16), 4096)])],
      ["a box claiming a 64-bit size it lacks", Buffer.concat([box("ftyp", Buffer.from("isom\0\0\0\0")), Buffer.from([0, 0, 0, 1, 0x6d, 0x6f, 0x6f, 0x76])])],
      ["nested boxes of size zero", box("moov", box("trak", box("mdia", Buffer.alloc(0), 0), 0))],
      ["a fragmented MP4", Buffer.concat([box("ftyp", Buffer.from("iso5\0\0\0\0")), box("moov", box("mvex", Buffer.alloc(0))), box("moof", Buffer.alloc(0))])],
      ["an EBML header alone", Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x84, 0x42, 0x82, 0x81, 0x77])],
      ["Matroska with an unknown-size header element", Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])],
   ])("%s", async (_, bytes) => {
      const file = join(await directory, "sample.mp4");
      await writeFile(file, bytes);
      expect(await readMediaHeader(file)).toBeUndefined();
   });

   it("a missing file", async () => {
      expect(await readMediaHeader(join(await directory, "missing.mp4"))).toBeUndefined();
   });
});
