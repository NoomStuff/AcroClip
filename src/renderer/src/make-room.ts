import { EyeOff, HardDrive, Scissors, Send } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { Clip } from "../../shared/types";

const settledDays = 30;
const bigClip = 100_000_000;

export interface RoomGroup {
   id: "leftovers" | "unwatched" | "sent" | "big";
   icon: LucideIcon;
   label: string;
   detail: string;
   bytes: number;
   count: number;
   /** The library search that shows these clips. Leftovers aren't clips, so they have none. */
   query?: string;
}

/** Only what was kept to undo a trim, plus smaller copies. Nothing here is the last of its kind. */
function leftoverBytes(clip: Clip): number {
   const shareables = clip.originalMissing ? 0 : clip.shareables.reduce((sum, shareable) => sum + shareable.size, 0);
   const kept = clip.untrimmed;
   // The recording's own size isn't listed, but it was cut without encoding again, so its length gives it away.
   return shareables + (kept && kept.end > kept.start ? (clip.size * kept.duration) / (kept.end - kept.start) : 0);
}

/** Where space can come from, with what's easiest to miss the least first. Groups can share clips. */
export function roomGroups(clips: readonly Clip[], now = Date.now()): RoomGroup[] {
   const old = clips.filter((clip) => !clip.originalMissing && clip.createdAt < now - settledDays * 86_400_000);
   const total = (list: readonly Clip[]) => ({ count: list.length, bytes: list.reduce((sum, clip) => sum + clip.size, 0) });
   const leftovers = clips.map(leftoverBytes).filter((bytes) => bytes > 0);
   const groups: RoomGroup[] = [
      {
         id: "leftovers",
         icon: Scissors,
         label: "Trim leftovers and shareables",
         detail: "Your clips stay, but old trims can't be widened.",
         count: leftovers.length,
         bytes: leftovers.reduce((sum, bytes) => sum + bytes, 0),
      },
      {
         id: "unwatched",
         icon: EyeOff,
         label: "Never watched",
         detail: "Saved over 30 days ago and not opened since.",
         query: "is:new before:30d ",
         ...total(old.filter((clip) => !clip.watched)),
      },
      {
         id: "sent",
         icon: Send,
         label: "Already sent",
         detail: "Copied or dragged out of AcroClip, and over 30 days old.",
         query: "is:shared before:30d ",
         ...total(old.filter((clip) => clip.shared)),
      },
      {
         id: "big",
         icon: HardDrive,
         label: "Over 100 MB each",
         detail: "The clips that take the most space.",
         query: "size:>100mb ",
         ...total(clips.filter((clip) => !clip.originalMissing && clip.size > bigClip)),
      },
   ];
   return groups.filter((group) => group.count > 0);
}
