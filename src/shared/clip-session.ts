import type { Clip } from "./types";

/** Clips saved within this long of each other belong to one session. */
export const sessionGap = 3 * 3_600_000;

/** The clips of the latest session, newest first. */
export function latestSession(clips: readonly Clip[]): Clip[] {
   const newest = clips.toSorted((a, b) => b.createdAt - a.createdAt);
   const end = newest.findIndex((clip, index) => index > 0 && newest[index - 1]!.createdAt - clip.createdAt > sessionGap);
   return end < 0 ? newest : newest.slice(0, end);
}
