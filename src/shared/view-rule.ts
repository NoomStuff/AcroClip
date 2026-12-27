import type { ViewEvent } from "./stats-log";

const viewSeconds = 5;
const sameViewMs = 15 * 60_000;

/**
 * Decides when a clip counts as watched. Playback of a clip with less than 15 minutes in between is one view, and it counts from
 * 5 watched seconds, or half of a clip shorter than 10. The player reports a view in parts, so a cut off run loses little of it.
 */
export class ViewRule {
   private readonly watching = new Map<string, { until: number; seconds: number; counted: boolean }>();

   /** Whether this part makes its view count, true once per view. Parts come in the order they ended, at `at`. */
   counts({ clipId, seconds, duration }: Pick<ViewEvent, "clipId" | "seconds" | "duration">, at: number): boolean {
      let view = this.watching.get(clipId);
      if (!view || at - seconds * 1000 - view.until >= sameViewMs) this.watching.set(clipId, (view = { until: at, seconds: 0, counted: false }));
      view.until = at;
      view.seconds += seconds;
      if (view.counted || view.seconds < Math.min(viewSeconds, duration / 2)) return false;
      view.counted = true;
      return true;
   }
}
