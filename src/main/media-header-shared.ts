import type { FileHandle } from "node:fs/promises";

export interface ProbeTags {
   title?: string;
   name?: string;
   handler_name?: string;
}
export interface ProbeStream {
   index?: number;
   codec_type?: string;
   codec_name?: string;
   width?: number;
   height?: number;
   avg_frame_rate?: string;
   start_pts?: number;
   duration_ts?: number;
   tags?: ProbeTags;
}
export interface ProbeResult {
   format?: { duration?: string | number; tags?: Record<string, string> };
   streams?: ProbeStream[];
}

// This reader reproduces the ffprobe fields probe() uses, but only for layouts it fully understands.
// Every other layout returns undefined so ffprobe stays the source of truth.
class Unsupported extends Error {}
export function check(condition: boolean): asserts condition {
   if (!condition) throw new Unsupported();
}

const readAhead = 16 * 1024;
const maxBuffered = 32 * 1024 * 1024;
const maxReads = 4096;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export class Source {
   private chunks: Array<{ start: number; data: Buffer }> = [];
   private reads = 0;
   private readonly handle: FileHandle;
   readonly size: number;
   constructor(handle: FileHandle, size: number) {
      this.handle = handle;
      this.size = size;
   }

   async bytes(offset: number, length: number): Promise<Buffer> {
      check(
         Number.isSafeInteger(offset) && Number.isSafeInteger(length) && offset >= 0 && length >= 0 && length <= maxBuffered && offset + length <= this.size
      );
      for (const chunk of this.chunks) {
         const from = offset - chunk.start;
         if (from >= 0 && from + length <= chunk.data.length) return chunk.data.subarray(from, from + length);
      }
      check(++this.reads <= maxReads);
      const size = Math.min(this.size - offset, Math.max(length, readAhead));
      const data = Buffer.allocUnsafe(size);
      let filled = 0;
      while (filled < size) {
         const { bytesRead } = await this.handle.read(data, filled, size - filled, offset + filled);
         check(bytesRead > 0);
         filled += bytesRead;
      }
      if (size <= readAhead) {
         this.chunks.push({ start: offset, data });
         if (this.chunks.length > 64) this.chunks.shift();
      }
      return data.subarray(0, length);
   }
}

export function cString(bytes: Buffer): string {
   const end = bytes.indexOf(0);
   return utf8.decode(end < 0 ? bytes : bytes.subarray(0, end));
}

/** av_dict_set: keys match ASCII case-insensitively and the newest spelling wins. */
export class Metadata {
   private readonly entries = new Map<string, { key: string; value: string }>();
   set(key: string, value: string | undefined, keepExisting = false): void {
      const folded = key.replace(/[a-z]/g, (letter) => letter.toUpperCase());
      if (keepExisting && this.entries.has(folded)) return;
      this.entries.delete(folded);
      if (value !== undefined) this.entries.set(folded, { key, value });
   }
   get(key: string): string | undefined {
      for (const entry of this.entries.values()) if (entry.key === key) return entry.value;
      return undefined;
   }
   streamTags(): ProbeTags | undefined {
      const tags: ProbeTags = {};
      for (const key of ["title", "name", "handler_name"] as const) {
         const value = this.get(key);
         if (value !== undefined) tags[key] = value;
      }
      return Object.keys(tags).length ? tags : undefined;
   }
}

/** av_reduce from libavutil, for non-negative input. */
export function reduceRational(num: bigint, den: bigint, max: bigint): [bigint, bigint] {
   const gcd = (a: bigint, b: bigint): bigint => (b ? gcd(b, a % b) : a);
   const divisor = gcd(num, den);
   if (divisor) {
      num /= divisor;
      den /= divisor;
   }
   let a0: [bigint, bigint] = [0n, 1n],
      a1: [bigint, bigint] = [1n, 0n];
   if (num <= max && den <= max) {
      a1 = [num, den];
      den = 0n;
   }
   while (den) {
      let x = num / den;
      const next = num - den * x;
      const a2n = x * a1[0] + a0[0],
         a2d = x * a1[1] + a0[1];
      if (a2n > max || a2d > max) {
         if (a1[0]) x = (max - a0[0]) / a1[0];
         if (a1[1]) x = x < (max - a0[1]) / a1[1] ? x : (max - a0[1]) / a1[1];
         if (den * (2n * x * a1[1] + a0[1]) > num * a1[1]) a1 = [x * a1[0] + a0[0], x * a1[1] + a0[1]];
         break;
      }
      a0 = a1;
      a1 = [a2n, a2d];
      num = den;
      den = next;
   }
   return a1;
}

export const frameRate = ([num, den]: [bigint, bigint]) => `${num}/${den}`;

export class Bits {
   private position = 0;
   private readonly data: Buffer;
   constructor(data: Buffer) {
      this.data = data;
   }
   read(count: number): number {
      let value = 0;
      for (let index = 0; index < count; index++) {
         const byte = this.data[this.position >> 3];
         check(byte !== undefined);
         value = value * 2 + ((byte >> (7 - (this.position & 7))) & 1);
         this.position++;
      }
      return value;
   }
   skip(count: number): void {
      check(this.position + count <= this.data.length * 8);
      this.position += count;
   }
   flag(): boolean {
      return this.read(1) === 1;
   }
   /** Exp-Golomb ue(v). */
   unsigned(): number {
      let zeros = 0;
      while (!this.read(1)) check(++zeros < 32);
      return 2 ** zeros - 1 + this.read(zeros);
   }
   signed(): number {
      const value = this.unsigned();
      return value & 1 ? (value + 1) / 2 : -value / 2;
   }
   /** show_bits, which reads zero padding past the end. */
   peek(count: number): number {
      let value = 0;
      for (let index = 0; index < count; index++) {
         const at = this.position + index;
         value = value * 2 + (((this.data[at >> 3] ?? 0) >> (7 - (at & 7))) & 1);
      }
      return value;
   }
}

/** av_rescale with AV_ROUND_NEAR_INF. */
export function rescale(value: bigint, multiply: bigint, divide: bigint): bigint {
   check(divide > 0n);
   const magnitude = ((value < 0n ? -value : value) * multiply + divide / 2n) / divide;
   return value < 0n ? -magnitude : magnitude;
}

const aacObjectTypes = new Set([1, 2, 3, 4, 6, 7]);
const aacChannelLayouts = new Set([1, 2, 3, 4, 5, 6, 7, 11, 12, 14]);

/** Accepts AAC setups the decoder opens with nothing but this configuration. ffprobe reports no streams at all when it can't. */
export function checkAacConfig(config: Buffer) {
   const bits = new Bits(config);
   const objectType = () => {
      const value = bits.read(5);
      return value === 31 ? 32 + bits.read(6) : value;
   };
   const sampleRate = () => {
      const index = bits.read(4);
      check(index <= 12 || index === 15);
      if (index === 15) bits.read(24);
   };
   // avpriv_mpeg4audio_get_config2 resolves SBR and PS to the underlying type, except for the MP3onMP4 draft layout.
   let type = objectType();
   sampleRate();
   check(aacChannelLayouts.has(bits.read(4)));
   if (type === 5 || (type === 29 && !(bits.peek(3) & 0x03 && !(bits.peek(9) & 0x3f)))) {
      sampleRate();
      type = objectType();
   }
   check(aacObjectTypes.has(type));
}
