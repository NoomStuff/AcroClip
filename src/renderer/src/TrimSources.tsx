import { Volume2, VolumeX } from "lucide-react";
import type { TrimSourceChoice } from "./useTrimSources";

/** One switch per recorded source. What's off is left out of the trim. */
export function TrimSources({ choice: { sources, off, setOff }, disabled, pending }: { choice: TrimSourceChoice; disabled: boolean; pending: boolean }) {
   return (
      <div className="trim-sources" role="group" aria-label="Sources to keep" aria-busy={pending || undefined}>
         {sources.map(({ index, title }) => {
            const on = !off.includes(index);
            const last = on && off.length === sources.length - 1;
            const Icon = on ? Volume2 : VolumeX;
            return (
               <button
                  type="button"
                  key={index}
                  className="button"
                  aria-pressed={on}
                  aria-disabled={last || undefined}
                  disabled={disabled}
                  data-tooltip={last ? "Keep at least one source" : title}
                  data-tooltip-overflow={last ? undefined : ""}
                  onClick={() => !last && setOff(on ? [...off, index] : off.filter((item) => item !== index))}
               >
                  <Icon size={15} aria-hidden="true" />
                  <span className="truncate">{title}</span>
               </button>
            );
         })}
      </div>
   );
}
