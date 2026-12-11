import { useRef } from "react";
import type { Clip, SavingClip } from "../../shared/types";

export function landedClip(saving: SavingClip, clips: readonly Clip[], platform: string): Clip | undefined {
   if (!saving.path) return undefined;
   const key = (path: string) => (platform === "linux" ? path : path.toLowerCase());
   const target = key(saving.path);
   return clips.find((clip) => key(clip.path) === target);
}

export function pendingSaves(saving: readonly SavingClip[], clips: readonly Clip[], platform: string): SavingClip[] {
   return saving.filter((item) => !landedClip(item, clips, platform));
}

export interface Arrival {
   layoutKey: string;
   thumbnail?: string;
   landed?: boolean;
}

// A save leaves the state in the same update its clip arrives in, so its last copy is kept until then.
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
