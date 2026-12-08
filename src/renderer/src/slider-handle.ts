import { useRef } from "react";
import type { MouseEvent } from "react";

const slack = 6;

// A click on the track moves the handle first, so the check must run on that click.
export function useHandleReset(thumbSelector: string, reset: () => void) {
   const onHandle = useRef(false);
   return {
      onMouseDown(event: MouseEvent<HTMLInputElement>) {
         if (event.detail > 1) return;
         const thumb = event.currentTarget.parentElement?.querySelector(thumbSelector)?.getBoundingClientRect();
         onHandle.current =
            !!thumb &&
            event.clientX >= thumb.left - slack &&
            event.clientX <= thumb.right + slack &&
            event.clientY >= thumb.top - slack &&
            event.clientY <= thumb.bottom + slack;
      },
      onDoubleClick() {
         if (onHandle.current) reset();
      },
   };
}
