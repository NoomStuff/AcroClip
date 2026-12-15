import { useEffect, useState } from "react";
import type { RefObject } from "react";

/** Whether the player fills the screen, zooming it in and out as it changes. */
export function usePlayerFullscreen(player: RefObject<HTMLElement | null>): boolean {
   const [fullscreen, setFullscreen] = useState(false);
   useEffect(() => {
      const zoom = (from: number, opacity: number, duration: number) => {
         if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
         player.current?.animate(
            [
               { opacity, transform: `scale(${from})` },
               { opacity: 1, transform: "none" },
            ],
            {
               duration,
               easing: "cubic-bezier(0.2, 0.9, 0.3, 1)",
            }
         );
      };
      let wasFullscreen = false;
      const changed = () => {
         const now = document.fullscreenElement === player.current;
         if (now !== wasFullscreen) zoom(now ? 0.97 : 1.02, now ? 0 : 0.72, now ? 200 : 160);
         wasFullscreen = now;
         setFullscreen(now);
      };
      document.addEventListener("fullscreenchange", changed);
      return () => document.removeEventListener("fullscreenchange", changed);
   }, [player]);
   return fullscreen;
}
