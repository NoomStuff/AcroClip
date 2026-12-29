import { useEffect, useRef } from "react";

/** A mouse wheel sends at least this much per notch. Touchpads start a swipe with smaller parts. */
const notch = 60;
/** A swipe this long passes one clip. */
const swipe = 260;
/** No swipe pauses this long while the fingers move. */
const restMs = 70;

interface WheelMoves {
   /** One notch of a mouse wheel: 1 for up or left, -1 for down or right. */
   step: (by: 1 | -1) => void;
   /** Part of a swipe in clips, with the same directions. */
   pull: (by: number, time: number) => void;
   release: () => void;
}

/** A mouse wheel steps, and a touchpad moves along with the fingers. */
export function useWheel(moves: WheelMoves): void {
   const latest = useRef(moves);
   latest.current = moves;
   useEffect(() => {
      let resting: ReturnType<typeof setTimeout> | undefined;
      let state: "idle" | "pulling" | "coasting" = "idle";
      let peak = 0;
      let last = 0;
      const rest = () => {
         if (state === "pulling") latest.current.release();
         state = "idle";
      };
      const wheel = (event: WheelEvent) => {
         if (event.ctrlKey || (event.target instanceof Element && event.target.closest(".menu"))) return;
         const raw = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
         const delta = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? raw * 33 : raw;
         if (!delta) return;
         const size = Math.abs(delta);
         if (state === "idle" && size >= notch) return latest.current.step(delta < 0 ? 1 : -1);
         clearTimeout(resting);
         resting = setTimeout(rest, restMs);
         // After the fingers lift, the system keeps sending ever smaller parts. Growing ones are a new swipe.
         if (state === "coasting" && size <= last * 1.5 + 4) {
            last = size;
            return;
         }
         if (state !== "pulling") peak = 0;
         state = "pulling";
         peak = Math.max(peak, size);
         last = size;
         if (peak > 16 && size < peak * 0.4) {
            latest.current.release();
            state = "coasting";
            return;
         }
         latest.current.pull(-delta / swipe, event.timeStamp);
      };
      window.addEventListener("wheel", wheel, { passive: true });
      return () => {
         clearTimeout(resting);
         window.removeEventListener("wheel", wheel);
      };
   }, []);
}
