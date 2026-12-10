import { Clock3, CornerDownRight, Plus, Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import type { ClipLength } from "../../shared/clip-lengths";
import { clipLengths, maxClipLengths, nextClipLength, withClipLengths } from "../../shared/clip-lengths";
import type { Preferences } from "../../shared/types";
import { useClipLengthRows } from "./clip-length-order";
import { formatTime } from "./format";
import { MotionList } from "./MotionList";
import { Field } from "./SettingsControls";
import { ShortcutInput } from "./ShortcutInput";
import { TimeInput } from "./TimeInput";
import { IconButton } from "./ui";
import { WarningIcon } from "./WarningIcon";

export function ClipLengths({
   draft,
   write,
   detail,
   clash,
   warning,
}: {
   draft: Preferences;
   write: (next: Preferences) => void;
   detail: string;
   clash: (index: number) => string[];
   warning: { message: string; error: boolean } | null;
}) {
   const lengths = clipLengths(draft);
   const [main, ...extras] = lengths;
   const floor = Math.max(5, ...extras.map((length) => length.seconds));
   const { rows, onBlur, added, removed } = useClipLengthRows(extras);
   const set = (next: ClipLength[]) => write(withClipLengths(draft, next));
   const edit = (index: number, patch: Partial<ClipLength>) => set(lengths.map((length, at) => (at === index ? { ...length, ...patch } : length)));
   const pair = (length: ClipLength, index: number, clashing: boolean, limit: { min: number; max: number; reason: string }, action: ReactNode) => (
      <div className="clip-combo">
         <div
            className="clip-length-control"
            {...(length.seconds === limit.min && limit.min > 5 ? { "data-tooltip": limit.reason } : {})}
            {...(length.seconds === limit.max && limit.max < 1800 ? { "data-tooltip": limit.reason } : {})}
         >
            {index === 0 && <WarningIcon message={warning?.message ?? ""} error={!!warning?.error} id="clip-length-message" />}
            <TimeInput
               min={limit.min}
               max={limit.max}
               value={length.seconds}
               label={index ? "Shorter clip length" : "Clip length"}
               onValueChange={(seconds) => edit(index, { seconds })}
            />
         </div>
         <ShortcutInput
            global
            clash={clashing}
            label={index ? "Shorter clip shortcut" : "Clip shortcut"}
            value={length.shortcut}
            onChange={(shortcut) => edit(index, { shortcut })}
         />
         {action}
      </div>
   );
   const add = () => {
      const next = [...lengths, nextClipLength(lengths)];
      set(next);
      added(next.slice(1));
   };
   return (
      <div className="clip-lengths" onBlur={onBlur}>
         <Field icon={Clock3} label="Save a clip" detail={detail} className={clash(0).length ? "shortcut-clash" : ""}>
            {pair(
               main!,
               0,
               clash(0).length > 0,
               { min: floor, max: 1800, reason: `Lower your ${formatTime(floor)} shorter clip first.` },
               lengths.length < maxClipLengths ? (
                  <IconButton label="Add a shorter clip" onClick={add}>
                     <Plus size={14} />
                  </IconButton>
               ) : (
                  <span className="clip-pair-spacer" aria-hidden="true" />
               )
            )}
         </Field>
         <MotionList items={rows.map(({ id, index }) => ({ id, at: index, length: extras[index]!, clashes: clash(index + 1) }))}>
            {({ at, length, clashes }) => {
               const index = at + 1;
               return (
                  <Field
                     icon={CornerDownRight}
                     label="Shorter clip"
                     className={`clip-length-extra${clashes.length ? " shortcut-clash" : ""}`}
                     {...(clashes.length ? { detail: `Also used by ${clashes.join(" and ")}` } : {})}
                  >
                     {pair(
                        length,
                        index,
                        clashes.length > 0,
                        { min: 5, max: main!.seconds, reason: `Can't be longer than Save a clip. That length is what AcroClip keeps.` },
                        <IconButton
                           label={`Remove the ${formatTime(length.seconds)} shorter clip`}
                           onClick={() => {
                              set(lengths.filter((_, other) => other !== index));
                              removed(at);
                           }}
                        >
                           <Trash2 size={14} />
                        </IconButton>
                     )}
                  </Field>
               );
            }}
         </MotionList>
      </div>
   );
}
