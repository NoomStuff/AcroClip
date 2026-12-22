import type { AppEvent, AudioLevels, DesktopAPI, NoticeOptions } from "../../shared/types";
import type { DragEvent } from "react";
import { clipDragType } from "./clip-drag";
import type { ClipDrag } from "./clip-drag";

// The context bridge clones each event once per listener, so one bridge subscription fans out here.
const listeners = new Set<(event: AppEvent) => void>();
let bridged = false;
function onEvent(listener: (event: AppEvent) => void): () => void {
   listeners.add(listener);
   if (!bridged) {
      bridged = true;
      window.acroClip.onEvent((event) => {
         for (const receive of [...listeners])
            try {
               receive(event);
            } catch (error) {
               // One failing view must not starve the others of updates.
               queueMicrotask(() => {
                  throw error;
               });
            }
      });
   }
   return () => {
      listeners.delete(listener);
   };
}
export const api: DesktopAPI = { ...window.acroClip, onEvent };

let meters = 0;
export function onAudioLevels(listener: (levels: AudioLevels) => void): () => void {
   const unsubscribe = onEvent((event) => {
      if (event.type === "audio-levels") listener(event.levels);
   });
   if (++meters === 1) api.showMeters(true);
   return () => {
      unsubscribe();
      if (--meters === 0) api.showMeters(false);
   };
}
const watchedFilters = new Map<string, number>();
const sendWatchedFilters = () => api.watchFilterLevels([...watchedFilters.keys()]);
// Levels reaching one filter, in dB; meters stay on while anything listens, since the recorder only reports them then.
export function onFilterLevels(filter: string, listener: (peak: number, rms: number, window: number) => void): () => void {
   const stopMeters = onAudioLevels(() => undefined);
   const unsubscribe = onEvent((event) => {
      if (event.type === "filter-levels" && event.filter === filter) listener(event.peak, event.rms, event.window);
   });
   watchedFilters.set(filter, (watchedFilters.get(filter) ?? 0) + 1);
   sendWatchedFilters();
   return () => {
      unsubscribe();
      const count = (watchedFilters.get(filter) ?? 1) - 1;
      if (count) watchedFilters.set(filter, count);
      else watchedFilters.delete(filter);
      sendWatchedFilters();
      stopMeters();
   };
}
/** Pass a key when the failure stays true until this action works: it then waits as a pill that the next success clears. */
export type Run = (action: () => Promise<unknown>, options?: { feedback?: "external"; key?: string }) => Promise<boolean>;
export function describeError(error: unknown): string {
   const message =
      typeof error === "string"
         ? error
         : error && typeof error === "object" && "message" in error && typeof error.message === "string" && error.message.trim()
           ? error.message
           : "Couldn't finish that. If it keeps happening, export logs from Settings.";
   return message.replace(/^Error invoking remote method '[^']+':\s*/, "").replace(/^Error:\s*/, "");
}

export type RendererFeedback = ({ kind: "notice"; message: string; error: boolean } & NoticeOptions) | { kind: "audio-status"; message: string };
export function reportFeedback(value: RendererFeedback): void {
   window.dispatchEvent(new CustomEvent<RendererFeedback>("acroclip-feedback", { detail: value }));
}
/** `batch` lists every file to drag along, read when the drag starts. */
export function fileDragProps(path: string | undefined, clip?: ClipDrag, batch?: () => string[]) {
   return {
      draggable: !!path,
      onDragStart: (event: DragEvent) => {
         if (clip && event.shiftKey) {
            event.dataTransfer.clearData();
            event.dataTransfer.setData(clipDragType, JSON.stringify(clip));
            event.dataTransfer.effectAllowed = "move";
            const bounds = event.currentTarget.getBoundingClientRect();
            event.dataTransfer.setDragImage(event.currentTarget, event.clientX - bounds.left, event.clientY - bounds.top);
         } else {
            event.preventDefault();
            if (path) api.dragFile(batch?.() ?? path);
         }
      },
      onDragEnd: () => {
         for (const target of document.querySelectorAll(".clip-drop-active")) target.classList.remove("clip-drop-active");
      },
   };
}
