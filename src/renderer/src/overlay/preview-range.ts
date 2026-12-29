import { loudestMoment } from "../loudness-curve";

const previewSeconds = 10;

/** The part of a clip a preview loops, in seconds: around its loudest moment, or the end when that isn't known. */
export function previewRange(duration: number, levels: readonly number[]): { start: number; end: number } {
   const loudest = (loudestMoment(levels) ?? 1) * duration;
   const start = Math.max(0, Math.min(duration - previewSeconds, loudest - previewSeconds / 2));
   return { start, end: Math.min(duration, start + previewSeconds) };
}
