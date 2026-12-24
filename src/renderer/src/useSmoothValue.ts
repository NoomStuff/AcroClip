import { useEffect, useLayoutEffect, useReducer, useRef } from "react";

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
export const pointerSmoothingMs = 20;

interface SmoothOptions {
   /** How fast a jump eases out. About 95% of it is gone after three times this. */
   settleMs: number;
   /** Smaller changes than this show right away. */
   jump?: number;
   /** Asked on every change. While true the value sticks to its target, as something under the pointer has to. */
   held?: () => boolean;
   /** A new key starts over at the target. */
   key?: string | number;
}

/**
 * Eases jumps by drawing the value at a distance from its target and letting that distance shrink.
 * The target can keep moving meanwhile, like a playhead during playback, without the drawn value trailing it.
 */
export function useSmoothValue(target: number, options: SmoothOptions): number {
   const [, render] = useReducer((count: number) => count + 1, 0);
   const distance = useRef(0);
   const targetRef = useRef(target);
   const keyRef = useRef(options.key);
   const frame = useRef(0);
   const last = useRef(0);
   const { settleMs } = options;

   useLayoutEffect(() => {
      const before = distance.current;
      const moved = target - targetRef.current;
      targetRef.current = target;
      if (options.key !== keyRef.current || reducedMotion()) distance.current = 0;
      else if (moved && Math.abs(moved) >= (options.jump ?? 0) && !options.held?.()) distance.current -= moved;
      keyRef.current = options.key;
      if (distance.current !== before) render();
   });

   useEffect(() => {
      if (!distance.current || frame.current) return;
      last.current = performance.now();
      const tick = (now: number) => {
         frame.current = 0;
         distance.current *= Math.exp(-Math.max(0, now - last.current) / settleMs);
         last.current = now;
         if (Math.abs(distance.current) < 0.0005) distance.current = 0;
         else frame.current = requestAnimationFrame(tick);
         render();
      };
      frame.current = requestAnimationFrame(tick);
   });
   useEffect(
      () => () => {
         cancelAnimationFrame(frame.current);
         frame.current = 0;
      },
      []
   );
   return target + distance.current;
}
