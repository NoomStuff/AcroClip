import { useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { ChevronUp } from "lucide-react";
import { IconButton } from "./ui";

const duration = 450;
const firstFrame = 16;
const easeOut = (progress: number) => 1 - (1 - progress) ** 4;

/** Scrolls up, then offers the way back down until you scroll yourself. */
export function BackToTop({ scroller }: { scroller: RefObject<HTMLElement | null> }) {
   const [shown, setShown] = useState(false);
   const [left, setLeft] = useState<number | null>(null);
   const frame = useRef(0);
   /** Where the button itself last scrolled to, so its own scroll events can be told from yours. */
   const placed = useRef<number | null>(null);
   const stop = () => {
      cancelAnimationFrame(frame.current);
      frame.current = 0;
   };
   useEffect(() => {
      const node = scroller.current;
      if (!node) return;
      const update = () => {
         if (frame.current || (placed.current !== null && Math.abs(node.scrollTop - placed.current) < 1)) return;
         placed.current = null;
         const far = node.scrollTop > node.clientHeight / 2;
         setShown(far);
         if (far) setLeft(null);
      };
      update();
      const interruptions = ["wheel", "pointerdown", "keydown"] as const;
      node.addEventListener("scroll", update, { passive: true });
      for (const type of interruptions) node.addEventListener(type, stop, { passive: true });
      return () => {
         stop();
         node.removeEventListener("scroll", update);
         for (const type of interruptions) node.removeEventListener(type, stop);
      };
   }, [scroller]);
   const glide = (node: HTMLElement, to: number) => {
      stop();
      const from = node.scrollTop;
      const start = performance.now() - firstFrame;
      const step = (now: number) => {
         const progress = Math.min(1, Math.max(firstFrame, now - start) / duration);
         node.scrollTop = from + (to - from) * easeOut(progress);
         placed.current = node.scrollTop;
         frame.current = progress < 1 ? requestAnimationFrame(step) : 0;
      };
      step(matchMedia("(prefers-reduced-motion: reduce)").matches ? start + duration : start);
   };
   return (
      <IconButton
         className="back-to-top"
         label={left === null ? "Back to top" : "Back down"}
         data-returning={left !== null || undefined}
         inert={!shown}
         onTransitionEnd={(event) => {
            if (!shown && event.propertyName === "opacity") setLeft(null);
         }}
         onClick={() => {
            const node = scroller.current;
            if (!node) return;
            setLeft(left === null ? node.scrollTop : null);
            glide(node, left ?? 0);
         }}
      >
         <ChevronUp size={18} />
      </IconButton>
   );
}
