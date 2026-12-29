import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { sourceTracks } from "../shared/source-tracks";
import type { SourceTrack } from "../shared/source-tracks";
import type { AudioTrack } from "../shared/types";
import { ffmpegBase, flags, runMedia } from "./media";
import type { MediaOptions } from "./media";

const sampleRate = 8000;
/** Sources don't join or leave Master halfway, so a long clip is measured by its start. */
const measuredSeconds = 600;
/** What AAC adds to Master and its sources stays about 15 dB under them, even for white noise. */
const mismatch = 0.1;
/** Energy per sample that counts as silence, a few steps of 16-bit sound. */
const silence = 10;

/**
 * Which of these tracks Master is the sum of, or nothing when it holds sound that none of them have.
 * The first signal is Master.
 */
export function mixedSignals(signals: readonly Int16Array[]): boolean[] | undefined {
   const length = Math.min(...signals.map((signal) => signal.length));
   if (!length) return undefined;
   const products = signals.map((a, row) =>
      signals.map((b, column) => {
         let sum = 0;
         if (column >= row) for (let index = 0; index < length; index++) sum += a[index]! * b[index]!;
         return sum;
      })
   );
   const product = (a: number, b: number) => products[Math.min(a, b)]![Math.max(a, b)]!;
   const mixed = signals.map(() => true);
   /** The energy left when the mixed tracks are taken out of Master. */
   const left = () => {
      const weights = mixed.map((used, index): number => (index === 0 ? 1 : used ? -1 : 0));
      return weights.reduce((sum, a, row) => sum + weights.reduce((inner, b, column) => inner + a * b * product(row, column), 0), 0);
   };
   for (;;) {
      const before = left();
      let best: { index: number; gain: number } | undefined;
      // The recorder keeps the first of two repeated sources in Master, so the later one is the one to drop.
      for (let index = signals.length - 1; index > 0; index--) {
         if (!mixed[index]) continue;
         mixed[index] = false;
         const gain = before - left();
         mixed[index] = true;
         if (gain > product(index, index) * 0.5 + silence * length && gain > (best?.gain ?? 0) * 1.001) best = { index, gain };
      }
      if (!best) break;
      mixed[best.index] = false;
   }
   const sources = mixed.slice(1);
   if (left() > product(0, 0) * mismatch + silence * length || !sources.includes(true)) return undefined;
   return sources;
}

/** The sources that can be left out of a clip. Empty unless its sound proves that the first track is a mix of the others. */
export async function separableSources(
   path: string,
   tracks: readonly AudioTrack[],
   work: string,
   options: Pick<MediaOptions, "signal"> = {}
): Promise<SourceTrack[]> {
   const sources = sourceTracks(tracks);
   if (!sources.length) return [];
   await mkdir(work, { recursive: true });
   try {
      const files = tracks.map(({ index }) => ({ index, path: join(work, `${index}.pcm`) }));
      await runMedia(
         "ffmpeg",
         [
            ...ffmpegBase,
            "-y",
            "-t",
            String(measuredSeconds),
            "-i",
            path,
            ...files.flatMap((file) => [
               "-map",
               `0:${file.index}`,
               ...flags(`-af aresample=${sampleRate}:async=1:first_pts=0 -ac 1 -c:a pcm_s16le -f s16le`),
               file.path,
            ]),
         ],
         { ...options, belowNormal: true }
      );
      const signals = await Promise.all(
         files.map(async (file) => {
            const { buffer, byteOffset, byteLength } = await readFile(file.path);
            return new Int16Array(buffer.slice(byteOffset, byteOffset + (byteLength & ~1)));
         })
      );
      const mixed = mixedSignals(signals);
      return mixed ? sources.map((source, index) => ({ ...source, inMaster: mixed[index]! })) : [];
   } finally {
      await rm(work, { recursive: true, force: true }).catch(() => undefined);
   }
}
