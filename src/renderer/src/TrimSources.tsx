import { AudioLines } from "lucide-react";
import { DropdownSelect } from "./DropdownSelect";
import type { SourceTrack } from "../../shared/source-tracks";
import type { TrimSourceChoice } from "./useTrimSources";

const names = (sources: readonly SourceTrack[]) => sources.map(({ title }) => title).join(", ");

/** Which recorded sources the trim keeps. */
export function TrimSources({ choice: { sources, off, setOff }, disabled, pending }: { choice: TrimSourceChoice; disabled: boolean; pending: boolean }) {
   const kept = sources.filter(({ index }) => !off.includes(index));
   const without = sources.filter(({ index }) => off.includes(index));
   const summary = !without.length
      ? "All audio"
      : !kept.length
        ? "No audio"
        : kept.length < without.length
          ? `Only ${names(kept)}`
          : `Without ${names(without)}`;
   return (
      <DropdownSelect
         label="Sources to keep"
         className="trim-sources"
         placement="up"
         multiple
         disabled={disabled}
         options={sources.map(({ index, title }) => ({ value: String(index), label: title }))}
         value={kept.map(({ index }) => String(index))}
         onChange={(values) => setOff(sources.filter(({ index }) => !values.includes(String(index))).map(({ index }) => index))}
         triggerContent={
            <>
               <AudioLines size={16} aria-hidden="true" aria-busy={pending || undefined} />
               <span className="truncate" data-tooltip={summary} data-tooltip-overflow="">
                  {summary}
               </span>
            </>
         }
      />
   );
}
