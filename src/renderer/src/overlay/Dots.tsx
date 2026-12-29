import { useRef } from "react";
import type { CSSProperties } from "react";
import { useGlide } from "./useGlide";

/** As many as fit across a small screen. Beyond that they scroll along, smaller at the ends that go on. */
const most = 41;

/** Which clip is in front and how many there are, with the newest on the right like in the deck. */
export function Dots({ keys, index, onPick }: { keys: readonly string[]; index: number; onPick: (index: number) => void }) {
   const count = keys.length;
   const shown = Math.min(count, most);
   const first = Math.max(0, Math.min(count - shown, count - 1 - index - Math.floor(most / 2)));
   const middle = first + (shown - 1) / 2;
   const marker = useRef<HTMLSpanElement>(null);
   useGlide(marker, count - 1 - index - middle);
   return (
      <div className="overlay-dots" role="group" aria-label={`Clip ${index + 1} of ${count}`} hidden={count < 2} style={{ "--count": shown } as CSSProperties}>
         {keys.map((key, position) => {
            const place = count - 1 - position;
            const outside = place < first || place >= first + shown;
            const goesOn = (place === first && first > 0) || (place === first + shown - 1 && first + shown < count);
            return (
               <button
                  key={key}
                  type="button"
                  tabIndex={-1}
                  inert={outside}
                  aria-label={`Clip ${position + 1}`}
                  aria-current={position === index || undefined}
                  style={{ "--place": place - middle, "--size": outside ? 0 : goesOn ? 0.5 : 1 } as CSSProperties}
                  onClick={() => onPick(position)}
               />
            );
         })}
         <span ref={marker} />
      </div>
   );
}
