import { useState } from "react";
import type { Clip } from "../../../shared/types";

/** Shows a tag as changed before that's saved, so a quick second press turns over what's on screen. */
export function useTagChanges(save: (clipId: string, tagId: string, tagged: boolean) => Promise<unknown>) {
   const [changes, setChanges] = useState<ReadonlyMap<string, { tagged: boolean }>>(new Map());
   const tagged = (clip: Clip, tagId: string) => changes.get(`${clip.id}:${tagId}`)?.tagged ?? clip.categories.includes(tagId);
   const toggle = async (clip: Clip, tagId: string) => {
      const key = `${clip.id}:${tagId}`;
      const change = { tagged: !tagged(clip, tagId) };
      setChanges((current) => new Map(current).set(key, change));
      await save(clip.id, tagId, change.tagged);
      setChanges((current) => (current.get(key) === change ? new Map([...current].filter(([other]) => other !== key)) : current));
   };
   return { tagged, toggle };
}
