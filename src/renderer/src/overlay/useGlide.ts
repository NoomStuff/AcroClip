import { useLayoutEffect, useRef } from "react";
import type { RefObject } from "react";

const headRate = 26;
const tailRate = 13;

/**
 * Moves a marker to its place by its two ends. The one in front is quicker, so the marker stretches along the way and more so at speed,
 * and new places on the way only bend its course. Sets --at to its middle and --stretch to its extra length, both in places.
 */
export function useGlide(marker: RefObject<HTMLElement | null>, place: number): void {
   const ends = useRef<{ left: number; right: number; time: number } | null>(null);
   useLayoutEffect(() => {
      const paint = ({ left, right }: { left: number; right: number }) => {
         marker.current?.style.setProperty("--at", ((left + right) / 2).toFixed(4));
         marker.current?.style.setProperty("--stretch", (right - left).toFixed(4));
      };
      if (!ends.current || matchMedia("(prefers-reduced-motion: reduce)").matches) {
         ends.current = { left: place, right: place, time: 0 };
         return paint(ends.current);
      }
      const current = ends.current;
      let frame = 0;
      const step = (time: number) => {
         const elapsed = current.time ? Math.min((time - current.time) / 1000, 0.05) : 1 / 120;
         current.time = time;
         const older = place < (current.left + current.right) / 2;
         current.left += (place - current.left) * (1 - Math.exp(-(older ? headRate : tailRate) * elapsed));
         current.right += (place - current.right) * (1 - Math.exp(-(older ? tailRate : headRate) * elapsed));
         if (Math.abs(place - current.left) < 0.002 && Math.abs(place - current.right) < 0.002) Object.assign(current, { left: place, right: place, time: 0 });
         else frame = requestAnimationFrame(step);
         paint(current);
      };
      frame = requestAnimationFrame(step);
      return () => cancelAnimationFrame(frame);
   }, [marker, place]);
}
