import type { TrimResult } from "../../shared/types";
export interface TrimRange {
   start: number;
   end: number;
}
export type TrimEdge = "start" | "end";

export function minimumTrimLength(frameRate: number | undefined): number {
   return Math.max(0.1, frameRate && frameRate > 0 ? 2 / frameRate : 0);
}
export function trimStep(frameRate: number | undefined): number {
   return 1 / (frameRate && frameRate > 0 ? Math.min(frameRate, 240) : 30);
}
export function moveTrimEdge(range: TrimRange, edge: TrimEdge, value: number, duration: number, minimum: number): TrimRange {
   const gap = Math.min(minimum, duration);
   if (edge === "start") return { start: Math.min(Math.max(0, value), Math.max(0, range.end - gap)), end: range.end };
   return { start: range.start, end: Math.max(Math.min(duration, value), Math.min(duration, range.start + gap)) };
}
/** Whether the handles moved off `base`, the range the clip has now. */
export function trimChanged(range: TrimRange, base: TrimRange, frameRate: number | undefined): boolean {
   const tolerance = trimStep(frameRate) / 2;
   return Math.abs(range.start - base.start) > tolerance || Math.abs(range.end - base.end) > tolerance;
}
export function trimNotice(result: TrimResult, mode: "copy" | "replace"): string {
   if (result.restored) return mode === "copy" ? "Saved a copy of the full recording." : "Restored the full clip.";
   const extra = result.extended >= 0.05 ? ` It runs ${result.extended.toFixed(1)}s longer, since this video can only be cut at keyframes.` : "";
   return `${mode === "copy" ? "Trimmed copy saved." : "Clip trimmed."}${extra}`;
}
export function lastKeptTime(range: TrimRange): number {
   return Math.max(range.start, range.end - 0.001);
}
export function formatTrimTime(seconds: number): string {
   const tenths = Math.max(0, Math.floor(seconds * 10 + 1e-6));
   const whole = Math.floor(tenths / 10);
   return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}.${tenths % 10}`;
}
