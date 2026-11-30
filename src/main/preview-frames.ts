import type { PreviewFrame } from "../shared/types";

/** "ACPV", little-endian. Keep in step with native/linux-preview.cpp. */
export const PREVIEW_FRAME_MAGIC = 0x56504341;
export const PREVIEW_HEADER_BYTES = 16;
/** The recorder sends at most 640x360. Anything past this is a broken stream, not a frame. */
const MAXIMUM_SIDE = 1920;

/**
 * Splits the recorder's preview stream into RGBA frames.
 *
 * Each frame is a 16 byte header (magic, width, height, byte length, all u32
 * little-endian) and width * height * 4 bytes of RGBA. Socket chunks are about
 * 64 KB, so each frame collects into its own buffer instead of re-joining the
 * backlog on every chunk.
 */
export class PreviewFrameReader {
   private header = Buffer.alloc(PREVIEW_HEADER_BYTES);
   private headerFilled = 0;
   private frame: { width: number; height: number; pixels: Uint8Array<ArrayBuffer>; filled: number } | null = null;
   private failed = false;
   private readonly onFrame: (frame: PreviewFrame) => void;
   private readonly onInvalid: (reason: string) => void;

   constructor(onFrame: (frame: PreviewFrame) => void, onInvalid: (reason: string) => void = () => undefined) {
      this.onFrame = onFrame;
      this.onInvalid = onInvalid;
   }

   push(chunk: Buffer): void {
      let offset = 0;
      while (!this.failed && offset < chunk.length) {
         if (!this.frame) {
            const copied = chunk.copy(this.header, this.headerFilled, offset, Math.min(chunk.length, offset + PREVIEW_HEADER_BYTES - this.headerFilled));
            this.headerFilled += copied;
            offset += copied;
            if (this.headerFilled < PREVIEW_HEADER_BYTES) return;
            this.headerFilled = 0;
            const magic = this.header.readUInt32LE(0);
            const width = this.header.readUInt32LE(4);
            const height = this.header.readUInt32LE(8);
            const length = this.header.readUInt32LE(12);
            if (magic !== PREVIEW_FRAME_MAGIC || !width || !height || width > MAXIMUM_SIDE || height > MAXIMUM_SIDE || length !== width * height * 4) {
               // The stream has no way to resynchronize. Ignore the rest of it.
               this.failed = true;
               this.onInvalid(`Preview frame header was invalid (${magic.toString(16)}, ${width}x${height}, ${length} bytes)`);
               return;
            }
            this.frame = { width, height, pixels: new Uint8Array(length), filled: 0 };
         }
         const frame = this.frame;
         const copied = chunk.copy(frame.pixels, frame.filled, offset, Math.min(chunk.length, offset + frame.pixels.length - frame.filled));
         frame.filled += copied;
         offset += copied;
         if (frame.filled < frame.pixels.length) return;
         this.frame = null;
         this.onFrame({ width: frame.width, height: frame.height, pixels: frame.pixels });
      }
   }
}
