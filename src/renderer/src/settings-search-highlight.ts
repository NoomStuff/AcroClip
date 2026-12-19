import { useEffect, useLayoutEffect } from "react";
import type { RefObject } from "react";
import { searchableText, searchWords } from "./settings-catalog";
import type { SettingId } from "./settings-catalog";

/** Marks the searched words in the settings that match, using CSS highlights. */
export function useSearchHighlight(content: RefObject<HTMLElement | null>, query: string): void {
   // Highlights edit DOM text directly, without touching nodes React owns.
   useLayoutEffect(() => {
      const body = content.current?.querySelector(".settings-body");
      const words = searchWords(query);
      if (!words.length || !body) {
         CSS.highlights.delete("settings-search");
         return;
      }
      const ranges: Range[] = [];
      for (const item of body.querySelectorAll<HTMLElement>('.settings-item:not([data-unmatched]):not([aria-hidden="true"] *)')) {
         const id = item.dataset["setting"] as SettingId | undefined;
         if (!id) continue;
         const known = new Set(searchableText(id).map((text) => text.toLowerCase()));
         const walker = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
         for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const text = (node.textContent ?? "").toLowerCase();
            if (!known.has(text.trim())) continue;
            for (const word of words)
               for (let index = text.indexOf(word); index >= 0; index = text.indexOf(word, index + word.length)) {
                  if (index > 0 && /[\p{L}\p{N}]/u.test(text[index - 1]!)) continue;
                  const range = new Range();
                  range.setStart(node, index);
                  range.setEnd(node, index + word.length);
                  ranges.push(range);
               }
         }
      }
      CSS.highlights.set("settings-search", new Highlight(...ranges));
   });
   useEffect(
      () => () => {
         CSS.highlights.delete("settings-search");
      },
      []
   );
}
