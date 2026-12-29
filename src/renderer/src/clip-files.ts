import { sendableFile } from "../../shared/sendable";
import type { Clip, Shareable } from "../../shared/types";
import { formatSize, formatTime } from "./format";

export interface ClipFile {
   path: string;
   name: string;
   size: number;
   available: boolean;
}

/** Where a shared part sits in the clip as it is now, or only its length when a later trim cut into it, and which sources it leaves out. */
export function partLabel(clip: Pick<Clip, "duration" | "tracks" | "untrimmed">, part: NonNullable<Shareable["part"]>): string {
   const from = clip.untrimmed?.start ?? 0;
   const [start, end] = [part.start - from, part.end - from];
   const inside = start > -0.1 && end < clip.duration + 0.1;
   const range = inside ? `${formatTime(Math.max(0, start))} to ${formatTime(end)}` : `${formatTime(part.end - part.start)} long`;
   const without = part.without ?? [];
   if (!without.length) return range;
   const recorded = (clip.untrimmed?.sound?.tracks ?? clip.tracks).length - 1;
   const sources = `without ${without.length >= recorded ? "audio" : without.length > 2 ? `${without.length} sources` : without.map((source) => source.title).join(" and ")}`;
   const whole = start < 0.1 && end > clip.duration - 0.1;
   return inside && whole ? sources : `${range} ${sources}`;
}

export function clipFiles(clip: Clip): { original: ClipFile; shareables: ClipFile[] } {
   return {
      original: { path: clip.path, name: "Clip", size: clip.size, available: !clip.originalMissing },
      shareables: clip.shareables.map((shareable, index) => ({
         path: shareable.path,
         name: `Shareable${clip.shareables.length > 1 ? ` ${index + 1}` : ""}${shareable.part ? ` (${partLabel(clip, shareable.part)})` : ""}`,
         size: shareable.size,
         available: true,
      })),
   };
}

export function defaultClipFile(clip: Clip): ClipFile | undefined {
   const { original, shareables } = clipFiles(clip);
   const whole = shareables[clip.shareables.findLastIndex((shareable) => !shareable.part)];
   return whole ?? (original.available ? original : shareables.at(-1));
}

/** What to send right away under a size limit: the shareable made for it, or the clip when it's that small already. */
export function readyToSend(clip: Clip, limitMB: number): ClipFile | undefined {
   const { original, shareables } = clipFiles(clip);
   const path = sendableFile(clip, limitMB)?.path;
   return [original, ...shareables].find((file) => file.path === path);
}

/** Names the copy by what it copies, since a clip under the limit is sent as it is. */
export const copyLabel = (clip: Clip, file: ClipFile): string => (file.path === clip.path ? "Copy clip" : "Copy shareable");
export const clipFileLabel = (file: ClipFile): string => `${file.name} · ${formatSize(file.size)}`;
export const copiedMessage = (file: ClipFile): string => `Copied ${file.name.toLowerCase()} · ${formatSize(file.size)}`;
