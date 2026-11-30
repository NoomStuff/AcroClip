import { describe, expect, it } from "vitest";
import { PREVIEW_FRAME_MAGIC, PREVIEW_HEADER_BYTES, PreviewFrameReader } from "./preview-frames";
import type { PreviewFrame } from "../shared/types";

function encode(width: number, height: number, fill: number, length = width * height * 4, magic = PREVIEW_FRAME_MAGIC): Buffer {
   const header = Buffer.alloc(PREVIEW_HEADER_BYTES);
   header.writeUInt32LE(magic, 0);
   header.writeUInt32LE(width, 4);
   header.writeUInt32LE(height, 8);
   header.writeUInt32LE(length, 12);
   return Buffer.concat([header, Buffer.alloc(width * height * 4, fill)]);
}

function read(chunks: Buffer[]) {
   const frames: PreviewFrame[] = [];
   const invalid: string[] = [];
   const reader = new PreviewFrameReader(
      (frame) => frames.push(frame),
      (reason) => invalid.push(reason)
   );
   for (const chunk of chunks) reader.push(chunk);
   return { frames, invalid };
}

describe("preview frame stream", () => {
   it("reads frames that arrive whole, together, or split at any byte", () => {
      const stream = Buffer.concat([encode(4, 2, 7), encode(2, 2, 9)]);
      for (const size of [1, 3, 16, 17, 40, stream.length]) {
         const chunks: Buffer[] = [];
         for (let offset = 0; offset < stream.length; offset += size) chunks.push(stream.subarray(offset, offset + size));
         const { frames, invalid } = read(chunks);
         expect(invalid).toEqual([]);
         expect(frames.map(({ width, height }) => [width, height])).toEqual([
            [4, 2],
            [2, 2],
         ]);
         expect(frames[0]?.pixels.every((value) => value === 7)).toBe(true);
         expect(frames[1]?.pixels.every((value) => value === 9)).toBe(true);
      }
   });

   it("gives every frame its own pixel buffer, so the renderer can keep it", () => {
      const { frames } = read([Buffer.concat([encode(2, 2, 1), encode(2, 2, 2)])]);
      expect(frames[0]?.pixels.buffer).not.toBe(frames[1]?.pixels.buffer);
      expect(frames[0]?.pixels.byteLength).toBe(16);
      expect(frames[0]?.pixels.buffer.byteLength).toBe(16);
   });

   it("stops at a header it can't trust instead of misreading pixels as frames", () => {
      for (const broken of [encode(2, 2, 0, 16, 0x12345678), encode(2, 2, 0, 15), encode(4000, 2, 0, 32000)]) {
         const { frames, invalid } = read([broken, encode(2, 2, 3)]);
         expect(frames).toEqual([]);
         expect(invalid).toHaveLength(1);
      }
   });
});
