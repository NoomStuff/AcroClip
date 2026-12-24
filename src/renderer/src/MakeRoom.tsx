import { useMemo, useState } from "react";
import { ArrowRight, Trash2 } from "lucide-react";
import type { Clip } from "../../shared/types";
import { api } from "./desktop";
import type { Run } from "./desktop";
import { DialogPanel } from "./Dialog";
import { countClips, formatSize } from "./format";
import { roomGroups } from "./make-room";
import { Button } from "./ui";

export const makeRoomEvent = "acroclip-make-room";

export function MakeRoom({ clips, run, close, review }: { clips: readonly Clip[]; run: Run; close: () => void; review: (query: string) => void }) {
   const groups = useMemo(() => roomGroups(clips), [clips]);
   const [busy, setBusy] = useState(false);
   /** Leftovers skip the trash, so clearing them takes a second press. */
   const [sure, setSure] = useState(false);
   const clear = async () => {
      if (!sure) {
         setSure(true);
         return;
      }
      setSure(false);
      setBusy(true);
      await run(() => api.cleanUpNow());
      setBusy(false);
   };
   return (
      <DialogPanel title="Free up space" close={close} className="make-room">
         {groups.length ? (
            <div className="rows">
               {groups.map(({ id, icon: Icon, label, detail, bytes, count, query }) => (
                  <div key={id} className="settings-row settings-surface">
                     <Icon className="settings-row-icon" size={20} aria-hidden="true" />
                     <div className="settings-row-copy">
                        <span className="field-label">{label}</span>
                        <p className="field-detail" data-tone={!query && sure ? "danger" : undefined}>
                           {!query && sure ? "This skips the trash and can't be undone." : detail}
                        </p>
                     </div>
                     <div className="make-room-size">
                        <strong>{formatSize(bytes)}</strong>
                        <span>{query ? countClips(count) : `from ${countClips(count)}`}</span>
                     </div>
                     {query ? (
                        <Button onClick={() => review(query)}>
                           Review
                           <ArrowRight size={15} />
                        </Button>
                     ) : (
                        <Button className={sure ? "destructive" : ""} busy={busy} onClick={() => void clear()} onBlur={() => setSure(false)}>
                           <Trash2 size={15} />
                           {sure ? "Delete" : "Clear"}
                        </Button>
                     )}
                  </div>
               ))}
            </div>
         ) : (
            <p>Nothing stands out. What's left is clips you've watched and kept.</p>
         )}
         {groups.some(({ query }) => query) && <p className="field-detail">Clips you delete still take up space until you empty the trash.</p>}
      </DialogPanel>
   );
}
