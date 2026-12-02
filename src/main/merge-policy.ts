import type { OverlapClips } from "../shared/types";
import { extendWindowSeconds } from "../shared/extend-window";

/** Where a saved clip's footage sits on the wall clock, in milliseconds. */
export interface SavedFootage {
   clipId: string;
   start: number;
   end: number;
   // One capture session and source. Clips from different sessions never share packets.
   session: string;
}

export function footageWindow(requestedAt: number, secondsSinceCapture: number, duration: number): { start: number; end: number } {
   const end = requestedAt - Math.max(0, secondsSinceCapture) * 1000;
   return { start: end - Math.max(0, duration) * 1000, end };
}

/** Merged clips stop growing here. Longer sessions belong in a full recording. */
export function mergeLimitSeconds(clipSeconds: number): number {
   return Math.min(600, 5 * clipSeconds);
}

export type MergeCandidate = { merge: true; seconds: number; added: number } | { merge: false; reason: string };

/**
 * The cheap check made when a save lands, so its notice can already say what
 * happened. The merge itself still verifies every shared packet. A refusal
 * says why, for the log.
 */
export function mergeCandidate(
   previous: SavedFootage | undefined,
   next: SavedFootage,
   options: { mode: OverlapClips; clipSeconds: number; previousUntouched: boolean }
): MergeCandidate {
   const refuse = (reason: string) => ({ merge: false as const, reason });
   if (options.mode !== "merge") return refuse("extending is off");
   if (!previous || previous.clipId === next.clipId) return refuse("nothing saved earlier to extend");
   if (!next.session) return refuse("it holds footage from before capture paused");
   if (!previous.session) return refuse("the previous clip holds footage from before capture paused");
   if (previous.session !== next.session) return refuse("the previous clip is from another capture session or source");
   if (!options.previousUntouched) return refuse("the previous clip was opened, changed or shared");
   if (!(next.end > previous.end)) return refuse("it ends before the previous clip");
   if (!(next.start < previous.end)) return refuse(`it starts ${seconds(next.start - previous.end)} after the previous clip ends`);
   const window = extendWindowSeconds(options.clipSeconds);
   if (next.end - previous.end > window * 1000)
      return refuse(`it ends ${seconds(next.end - previous.end)} after the previous clip, past the ${window} s window`);
   const length = (next.end - previous.start) / 1000;
   const limit = mergeLimitSeconds(options.clipSeconds);
   if (length > limit) return refuse(`the extended clip would run ${length.toFixed(1)} s, past the ${limit} s limit`);
   return { merge: true, seconds: length, added: (next.end - previous.end) / 1000 };
}

const seconds = (milliseconds: number) => `${(milliseconds / 1000).toFixed(1)} s`;
