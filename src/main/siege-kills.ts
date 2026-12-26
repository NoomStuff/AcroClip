import type { Clip } from "../shared/types";
import { ffmpegBase, flags, runMedia } from "./media";
import type { MediaOptions } from "./media";

// Sizes are for a 640x360 picture. Rainbow Six Siege stacks your own score lines at a fixed spot right of the crosshair.
const width = 36;
const height = 72;
const plane = width * height;
const frameRate = 2.5;
const slotTops = [49, 30, 11];
const barHeight = 17;
const memorySeconds = 1.2;
const streakGap = 15;
const longestClip = 15 * 60;

interface ScoreLine {
   amountWidth: number;
   amountPixels: number;
   labelWidth: number;
   labelPixels: number;
}
const within = (value: number, low: number, high: number) => value >= low && value <= high;

/** One planar YUV 4:4:4 picture of the score area. */
export type ScoreFrame = Uint8Array;
export const scoreFrame = { width, height };

function scoreLine(frame: ScoreFrame, top: number): ScoreLine | null {
   const luma = (x: number, y: number) => frame[y * width + x]!;
   const blue = (x: number, y: number) => frame[plane + y * width + x]!;
   const red = (x: number, y: number) => frame[plane * 2 + y * width + x]!;
   let bar = -1;
   let tallest = 0;
   for (let x = 26; x < 34; x++) {
      let pixels = 0;
      for (let y = top; y < top + barHeight; y++) if (blue(x, y) > 145 && red(x, y) < 118 && luma(x, y) > 70) pixels++;
      if (pixels > tallest) {
         tallest = pixels;
         bar = x;
      }
   }
   if (tallest < 12) return null;
   const text = (from: number, to: number): [number, number] => {
      let left = bar;
      let gap = 0;
      let pixels = 0;
      for (let x = bar - 2; x >= 0 && gap <= 5; x--) {
         let column = 0;
         for (let y = from; y < to; y++) if (luma(x, y) > 150 && Math.abs(blue(x, y) - 128) < 22 && Math.abs(red(x, y) - 128) < 22) column++;
         pixels += column;
         gap = column ? 0 : gap + 1;
         if (column) left = x;
      }
      return [bar - left, pixels];
   };
   const [amountWidth, amountPixels] = text(top + 2, top + 10);
   const [labelWidth, labelPixels] = text(top + 11, top + 17);
   return { amountWidth, amountPixels, labelWidth, labelPixels };
}

/** "+100" above "Kill". Assists, spotted enemies and round scores are wider or narrower, and teammates' kills show no line at all. */
function isKill(line: ScoreLine | null): boolean {
   return !!line && within(line.amountWidth, 15, 21) && within(line.amountPixels, 34, 60) && within(line.labelWidth, 8, 14) && within(line.labelPixels, 7, 26);
}

export function killTimes(frames: readonly ScoreFrame[], rate = frameRate): number[] {
   const shown = frames.map((frame) => slotTops.filter((top) => [0, 1, -1].some((offset) => isKill(scoreLine(frame, top + offset)))).length);
   const memory = Math.round(memorySeconds * rate);
   return shown.flatMap((count, index) => {
      const before = Math.max(0, ...shown.slice(Math.max(0, index - memory), index));
      return Array.from({ length: Math.max(0, count - before) }, () => index / rate);
   });
}

/** The first kill of the longest streak. Of equal streaks the last one wins, since people save a clip right after what they want to keep. */
export function bestStreak(kills: readonly number[]): number | null {
   const streaks: number[][] = [];
   for (const kill of kills) {
      const last = streaks.at(-1);
      if (last && kill - last.at(-1)! <= streakGap) last.push(kill);
      else streaks.push([kill]);
   }
   return streaks.reduce<number[]>((best, streak) => (streak.length >= best.length ? streak : best), [])[0] ?? null;
}

/** A clip from another recorder has no known game, so its folder or file name counts too. Whole recorded sessions would take minutes to search. */
export function showsSiege(clip: Pick<Clip, "source" | "relativePath" | "duration" | "width" | "height">): boolean {
   return (
      clip.duration <= longestClip && /rainbow[\s_-]*six/i.test(`${clip.source} ${clip.relativePath}`) && Math.abs(clip.width / clip.height - 16 / 9) < 0.02
   );
}

/** Reads keyframes only, on one thread, which takes about 1/25 of the work of decoding the whole clip. */
export async function siegeKills(path: string, options: Pick<MediaOptions, "signal"> = {}): Promise<number[]> {
   const output = await runMedia(
      "ffmpeg",
      [
         ...ffmpegBase,
         ...flags("-threads 1 -skip_frame nokey -i"),
         path,
         ...flags("-map 0:v:0 -an -vf"),
         `fps=${frameRate}:start_time=0:eof_action=pass,crop=iw*${width}/640:ih*${height}/360:iw*568/640:ih*140/360,scale=${width}:${height}:flags=area,format=yuv444p`,
         ...flags("-filter_threads 1 -c:v wrapped_avframe -strict -1 -f yuv4mpegpipe -"),
      ],
      { ...options, belowNormal: true, binary: true, maxOutput: 32 * 1024 * 1024 }
   );
   return killTimes(scoreFrames(Buffer.from(output, "latin1")));
}

export function scoreFrames(stream: Buffer): ScoreFrame[] {
   const marker = "FRAME\n".length;
   const size = marker + plane * 3;
   const start = stream.indexOf("\n") + 1;
   return Array.from({ length: Math.floor((stream.length - start) / size) }, (_, index) =>
      stream.subarray(start + index * size + marker, start + (index + 1) * size)
   );
}
