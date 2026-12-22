import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

const showDelay = 500;
const warmWindow = 400;

function truncated(element: HTMLElement): boolean {
   if (element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1) return true;
   return Array.from(element.querySelectorAll<HTMLElement>("*")).some((child) => child.clientWidth > 0 && child.scrollWidth > child.clientWidth + 1);
}

function tooltipTarget(node: EventTarget | null): HTMLElement | null {
   const element = node instanceof Element ? node.closest<HTMLElement>("[data-tooltip]") : null;
   const text = element?.dataset["tooltip"];
   if (!element || !text) return null;
   if (element.hasAttribute("data-tooltip-overflow")) return truncated(element) ? element : null;
   // A tooltip that only repeats the text already on screen adds nothing.
   const shown = (element.textContent ?? "").replace(/\s+/g, " ").trim().toLowerCase();
   return shown === text.replace(/\s+/g, " ").trim().toLowerCase() ? null : element;
}

/** A layer over the content, such as a card's drag image, passes the pointer on to what's under it. */
const coversTooltips = (node: EventTarget | null) => node instanceof Element && node.hasAttribute("data-tooltip-through");
function pointedTarget(event: PointerEvent): HTMLElement | null {
   if (!coversTooltips(event.target)) return tooltipTarget(event.target);
   return tooltipTarget(document.elementsFromPoint(event.clientX, event.clientY).find((element) => element.closest("[data-tooltip]")) ?? null);
}

interface Shown {
   text: string;
   anchor: DOMRect;
   side: "above" | "below" | "right";
}

export const TooltipLayer = memo(function TooltipLayer() {
   const [shown, setShown] = useState<Shown | null>(null);
   const [position, setPosition] = useState<{ left: number; top: number; side: Shown["side"] } | null>(null);
   const bubble = useRef<HTMLDivElement>(null);
   useEffect(() => {
      let current: HTMLElement | null = null;
      let timer: number | undefined;
      let closedAt = 0;
      let visible = false;
      const hide = () => {
         window.clearTimeout(timer);
         if (visible) closedAt = performance.now();
         visible = false;
         current = null;
         setShown(null);
      };
      const show = (element: HTMLElement) => {
         const text = element.dataset["tooltip"];
         if (!text || !element.isConnected) return;
         visible = true;
         setShown({ text, anchor: element.getBoundingClientRect(), side: element.dataset["tooltipSide"] === "right" ? "right" : "above" });
      };
      const enter = (element: HTMLElement | null) => {
         if (element === current) return;
         window.clearTimeout(timer);
         const warm = visible || performance.now() - closedAt < warmWindow;
         if (visible) closedAt = performance.now();
         visible = false;
         setShown(null);
         current = element;
         if (!element) return;
         if (warm) show(element);
         else timer = window.setTimeout(() => show(element), showDelay);
      };
      const over = (event: PointerEvent) => {
         if (event.pointerType === "touch" || event.buttons) return;
         enter(pointedTarget(event));
      };
      const move = (event: PointerEvent) => {
         if (coversTooltips(event.target)) over(event);
      };
      const focus = (event: FocusEvent) => {
         if (document.documentElement.hasAttribute("data-keyboard")) enter(tooltipTarget(event.target));
      };
      const key = (event: KeyboardEvent) => {
         if (event.key === "Escape") hide();
      };
      document.addEventListener("pointerover", over);
      document.addEventListener("pointermove", move, { passive: true });
      document.addEventListener("focusin", focus);
      document.addEventListener("focusout", hide);
      document.addEventListener("pointerdown", hide, true);
      document.addEventListener("wheel", hide, { passive: true, capture: true });
      document.addEventListener("scroll", hide, true);
      document.addEventListener("keydown", key, true);
      window.addEventListener("blur", hide);
      document.documentElement.addEventListener("pointerleave", hide);
      return () => {
         window.clearTimeout(timer);
         document.removeEventListener("pointerover", over);
         document.removeEventListener("pointermove", move);
         document.removeEventListener("focusin", focus);
         document.removeEventListener("focusout", hide);
         document.removeEventListener("pointerdown", hide, true);
         document.removeEventListener("wheel", hide, true);
         document.removeEventListener("scroll", hide, true);
         document.removeEventListener("keydown", key, true);
         window.removeEventListener("blur", hide);
         document.documentElement.removeEventListener("pointerleave", hide);
      };
   }, []);
   useLayoutEffect(() => {
      const node = bubble.current;
      if (!shown || !node) {
         setPosition(null);
         return;
      }
      const { width, height } = node.getBoundingClientRect();
      const gap = 8,
         edge = 8;
      const { anchor } = shown;
      const clampX = (left: number) => Math.min(window.innerWidth - width - edge, Math.max(edge, left));
      const clampY = (top: number) => Math.min(window.innerHeight - height - edge, Math.max(edge, top));
      if (shown.side === "right" && anchor.right + gap + width <= window.innerWidth - edge) {
         setPosition({ left: anchor.right + gap, top: clampY(anchor.top + anchor.height / 2 - height / 2), side: "right" });
         return;
      }
      const above = anchor.top - gap - height >= edge;
      setPosition({
         left: clampX(anchor.left + anchor.width / 2 - width / 2),
         top: above ? anchor.top - gap - height : anchor.bottom + gap,
         side: above ? "above" : "below",
      });
   }, [shown]);
   if (!shown) return null;
   return createPortal(
      <div
         ref={bubble}
         className="tooltip"
         role="tooltip"
         data-side={position?.side}
         style={position ? { left: position.left, top: position.top } : { left: 0, top: 0, visibility: "hidden" }}
      >
         {shown.text}
      </div>,
      document.fullscreenElement ?? document.body
   );
});
