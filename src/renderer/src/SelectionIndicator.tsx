import { useLayoutEffect, useRef } from "react";
import { createSelectionMotion } from "./selection-motion";
import { selectionBounce } from "./value-kick";

/** Slides to the selected item. When `identity` changes the items are a different set, so it moves there at once. */
export function SelectionIndicator({ value, identity = "", selector = "button.selected" }: { value: string; identity?: string; selector?: string }) {
   const marker = useRef<HTMLSpanElement>(null);
   const refresh = useRef<((resize: boolean, jump?: boolean) => void) | null>(null);
   const shownIdentity = useRef(identity);
   useLayoutEffect(() => {
      const element = marker.current,
         parent = element?.parentElement;
      if (!element || !parent) return;
      let selectedBefore: HTMLElement | null = null,
         shown = false,
         following = false;
      let lastTarget = { x: 0, y: 0 },
         lastSize = { width: 0, height: 0 };
      let resizing: ReturnType<typeof setTimeout> | undefined;
      const media = window.matchMedia("(prefers-reduced-motion: reduce)");
      const motion = createSelectionMotion(
         ({ x, y }) => {
            element.style.translate = `${x}px ${y}px`;
         },
         { request: (callback) => requestAnimationFrame(callback), cancel: (frame) => cancelAnimationFrame(frame) }
      );
      const update = (resize: boolean, jump = false) => {
         const selected = Array.from(parent.querySelectorAll<HTMLElement>(selector)).find((node) => !node.closest("[inert]"));
         if (!selected || !parent.getClientRects().length) {
            element.style.opacity = "0";
            shown = false;
            motion.to({ x: 0, y: 0 }, { x: 0, y: 0 }, true);
            return;
         }
         const bounds = parent.getBoundingClientRect(),
            visible = selected.getBoundingClientRect();
         // A dialog may still be scaling in, which its settled size must ignore.
         const scale = bounds.width / parent.offsetWidth || 1;
         const own = new DOMMatrixReadOnly(getComputedStyle(selected).transform);
         const rect = {
            width: visible.width / scale / (Math.hypot(own.a, own.b) || 1),
            height: visible.height / scale / (Math.hypot(own.c, own.d) || 1),
         };
         const target = {
            x: (visible.left + visible.width / 2 - bounds.left) / scale - rect.width / 2 - parent.clientLeft + parent.scrollLeft,
            y: (visible.top + visible.height / 2 - bounds.top) / scale - rect.height / 2 - parent.clientTop + parent.scrollTop,
         };
         const changed = selected !== selectedBefore;
         const layoutChanged =
            !changed &&
            [target.x - lastTarget.x, target.y - lastTarget.y, rect.width - lastSize.width, rect.height - lastSize.height].some((by) => Math.abs(by) > 0.5);
         // A slide in progress aims again instead of jumping, so nothing that nudges the layout can cut it short.
         const immediate = jump || !shown || media.matches || following || (!motion.moving && (resize || layoutChanged));
         if (changed && !immediate && (rect.width !== lastSize.width || rect.height !== lastSize.height)) {
            element.dataset["resizing"] = "";
            clearTimeout(resizing);
            resizing = setTimeout(() => delete element.dataset["resizing"], 360);
         } else if (immediate) delete element.dataset["resizing"];
         element.style.width = `${rect.width}px`;
         element.style.height = `${rect.height}px`;
         if (immediate || changed || layoutChanged)
            motion.to(target, { x: Math.max(0, parent.scrollWidth - rect.width), y: Math.max(0, parent.scrollHeight - rect.height) }, immediate);
         if (changed && !immediate && selectedBefore) selectionBounce(element, 0.035);
         element.style.opacity = "1";
         lastTarget = target;
         lastSize = { width: rect.width, height: rect.height };
         selectedBefore = selected;
         shown = true;
      };
      refresh.current = update;
      const resize = new ResizeObserver(() => update(false));
      const observe = () => {
         resize.observe(parent);
         for (const child of parent.querySelectorAll("button")) resize.observe(child);
      };
      observe();
      update(true);
      const mutations = new MutationObserver(() => {
         observe();
         update(false);
      });
      mutations.observe(parent, { subtree: true, attributes: true, attributeFilter: ["class", "hidden", "inert"], childList: true, characterData: true });
      const layout = () => update(true);
      let followFrame = 0;
      let followUntil = 0;
      const follow = (time: number) => {
         followFrame = 0;
         following = true;
         update(true);
         following = false;
         if (time < followUntil) followFrame = requestAnimationFrame(follow);
      };
      const listMotion = () => {
         followUntil = performance.now() + 340;
         if (!followFrame) followFrame = requestAnimationFrame(follow);
      };
      const release = () => {
         delete element.dataset["pressed"];
         window.removeEventListener("pointerup", release);
         window.removeEventListener("pointercancel", release);
      };
      const press = (event: PointerEvent) => {
         if (event.button !== 0 || !(event.target instanceof Element) || event.target.closest("input")) return;
         const item = event.target.closest<HTMLElement>(selector);
         if (!item || !parent.contains(item) || item.matches(":disabled")) return;
         element.dataset["pressed"] = "";
         window.addEventListener("pointerup", release);
         window.addEventListener("pointercancel", release);
      };
      parent.addEventListener("pointerdown", press);
      parent.addEventListener("list-motion", listMotion);
      parent.addEventListener("scroll", layout, { passive: true });
      media.addEventListener("change", layout);
      document.fonts.addEventListener("loadingdone", layout);
      return () => {
         clearTimeout(resizing);
         motion.dispose();
         refresh.current = null;
         resize.disconnect();
         mutations.disconnect();
         parent.removeEventListener("scroll", layout);
         parent.removeEventListener("pointerdown", press);
         release();
         parent.removeEventListener("list-motion", listMotion);
         cancelAnimationFrame(followFrame);
         media.removeEventListener("change", layout);
         document.fonts.removeEventListener("loadingdone", layout);
      };
   }, [selector]);
   useLayoutEffect(() => {
      refresh.current?.(false, shownIdentity.current !== identity);
      shownIdentity.current = identity;
   }, [value, identity]);
   return <span ref={marker} className="selection-indicator" aria-hidden="true" />;
}
