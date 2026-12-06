import { useRef } from "react";
import type { Clip, SavingClip } from "../../shared/types";

/** The clip a save produced, once it is in the library. Windows and macOS paths ignore case. */
export function landedClip(saving: SavingClip, clips: readonly Clip[], platform: string): Clip | undefined {
   if (!saving.path) return undefined;
   const key = (path: string) => (platform === "linux" ? path : path.toLowerCase());
   const target = key(saving.path);
   return clips.find((clip) => key(clip.path) === target);
}

/** Saves still on their way. One whose clip already arrived is shown as that clip instead. */
export function pendingSaves(saving: readonly SavingClip[], clips: readonly Clip[], platform: string): SavingClip[] {
   return saving.filter((item) => !landedClip(item, clips, platform));
}

/** A landed clip's card takes over the placeholder's slot and shows its picture until its own thumbnail loads. */
export interface Arrival {
   layoutKey: string;
   thumbnail?: string;
   /** Set once its card has shown the hand-over, so a card scrolled back into view doesn't repeat it. */
   landed?: boolean;
}

/**
 * Pairs each landed clip with the save it came from. A save leaves the state in the same update its
 * clip arrives in, so the last copy of every save is kept until its clip shows up.
 */
export function trackArrivals(
   tracked: Map<string, SavingClip>,
   arrivals: Map<string, Arrival>,
   saving: readonly SavingClip[],
   clips: readonly Clip[],
   platform: string
): void {
   for (const item of saving) tracked.set(item.id, item);
   for (const [id, item] of tracked) {
      const clip = landedClip(item, clips, platform);
      if (clip && !arrivals.has(clip.id)) arrivals.set(clip.id, { layoutKey: `saving:${id}`, ...(item.thumbnail ? { thumbnail: item.thumbnail } : {}) });
      if (clip || !saving.some((current) => current.id === id)) tracked.delete(id);
   }
   while (arrivals.size > 64) arrivals.delete(arrivals.keys().next().value!);
}

export function useArrivals(saving: readonly SavingClip[], clips: readonly Clip[], platform: string): ReadonlyMap<string, Arrival> {
   const tracked = useRef(new Map<string, SavingClip>());
   const arrivals = useRef(new Map<string, Arrival>());
   trackArrivals(tracked.current, arrivals.current, saving, clips, platform);
   return arrivals.current;
}
