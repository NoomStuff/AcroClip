import { useCallback, useMemo, useRef, useState } from "react";
import type { Clip } from "../../shared/types";
import { defaultClipFile } from "./clip-files";

export interface ClipSelection {
   clips: Clip[];
   has: (clipId: string) => boolean;
   /** Adds or removes one clip. A range adds everything between it and the last picked clip, if there is one. */
   select: (clipId: string, range: boolean) => void;
   selectAll: () => void;
   clear: () => void;
   files: () => string[];
   /** The whole selection when the dragged clip is part of it. */
   draggedWith: (clipId: string) => readonly string[];
}

/** A range extends the selection from the last picked clip that's still selected. With nothing selected it picks one clip. */
export function pickClips(ids: ReadonlySet<string>, order: readonly string[], clipId: string, range: boolean): Set<string> {
   const next = new Set(ids);
   if (!range) {
      if (!next.delete(clipId)) next.add(clipId);
      return next;
   }
   const places = new Map(order.map((id, index) => [id, index]));
   const to = places.get(clipId);
   if (to === undefined) return next;
   const from = places.get([...ids].findLast((id) => places.has(id)) ?? clipId)!;
   for (const id of order.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(id);
   // Added last, so the next range starts here.
   next.delete(clipId);
   return next.add(clipId);
}

/** Picked clips, in the order they show. A clip that a filter or fold hides stops counting, so no action reaches it. */
export function useClipSelection(shown: readonly Clip[]): ClipSelection {
   const [ids, setIds] = useState<ReadonlySet<string>>(() => new Set());
   const clips = useMemo(() => shown.filter((clip) => ids.has(clip.id)), [shown, ids]);
   const latest = useRef({ shown, clips });
   latest.current = { shown, clips };
   const has = useCallback((clipId: string) => ids.has(clipId), [ids]);
   const select = useCallback((clipId: string, range: boolean) => {
      const order = latest.current.shown.map((clip) => clip.id);
      setIds((current) => pickClips(current, order, clipId, range));
   }, []);
   const selectAll = useCallback(() => setIds(new Set(latest.current.shown.map((clip) => clip.id))), []);
   const clear = useCallback(() => setIds((current) => (current.size ? new Set() : current)), []);
   const files = useCallback(() => latest.current.clips.flatMap((clip) => defaultClipFile(clip)?.path ?? []), []);
   const draggedWith = useCallback((clipId: string) => {
      const picked = latest.current.clips;
      return picked.some((clip) => clip.id === clipId) ? picked.filter((clip) => !clip.originalMissing).map((clip) => clip.id) : [clipId];
   }, []);
   return { clips, has, select, selectAll, clear, files, draggedWith };
}
