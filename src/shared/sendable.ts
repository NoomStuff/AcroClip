import { shareableTargetAllowed } from "./shareable-target";
import type { Clip } from "./types";

export interface Sendable {
   path: string;
   size: number;
}

/** What to send right away under a size limit: the shareable made for it, or the clip when it's that small already. */
export function sendableFile(clip: Clip, limitMB: number): Sendable | undefined {
   const made = clip.shareables.findLast((shareable) => !shareable.part && shareable.targetMB === limitMB);
   if (made) return made;
   if (clip.originalMissing) return clip.shareables.at(-1);
   return shareableTargetAllowed(clip.size, limitMB) || !clip.size ? undefined : clip;
}
