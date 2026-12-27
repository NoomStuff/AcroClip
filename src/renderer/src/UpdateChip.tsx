import { useEffect, useState } from "react";
import { Download, FolderOpen, TriangleAlert } from "lucide-react";
import type { UpdateState } from "../../shared/types";
import { api } from "./desktop";
import type { Run } from "./desktop";
import { updateAction, updateDownloading, updateDownloadLabel } from "./update-action";

interface Props {
   state: UpdateState;
   run: Run;
   /** Counts the clicks on an update banner, which each open the label again. */
   request: number;
}

export function UpdateChip({ state, run, request }: Props) {
   const [announce, setAnnounce] = useState(true);
   const phase = state.state;
   const downloading = updateDownloading(state);
   const percent = state.indeterminate ? null : state.progress;
   const action = updateAction(state);
   const label = downloading ? updateDownloadLabel(state) : (action?.label ?? state.message);
   const Icon = phase === "downloaded" ? FolderOpen : phase === "error" ? TriangleAlert : Download;

   useEffect(() => {
      setAnnounce(true);
      const timer = window.setTimeout(() => setAnnounce(false), request ? 8000 : 3400);
      return () => window.clearTimeout(timer);
   }, [state.version, phase, request]);

   return (
      <div className={`update-chip-wrap${announce ? " announce" : ""}`}>
         <button
            type="button"
            className={phase}
            aria-label={label}
            aria-disabled={!action}
            data-tooltip={phase === "error" && state.message ? state.message : undefined}
            onClick={action ? () => void run(() => api[action.method]()) : undefined}
         >
            {downloading ? (
               <svg className={`update-chip-ring${percent == null ? " indeterminate" : ""}`} viewBox="0 0 24 24" aria-hidden="true">
                  <circle cx="12" cy="12" r="8.5" />
                  <circle cx="12" cy="12" r="8.5" pathLength="100" style={{ strokeDashoffset: 100 - (percent ?? 25) }} />
               </svg>
            ) : (
               <Icon size={12} aria-hidden="true" />
            )}
            <span>
               <span>{label}</span>
               {/* Holds the width of the longest percentage, so the chip stays still while it counts. */}
               {downloading && <span aria-hidden="true">Downloading 100%</span>}
            </span>
         </button>
      </div>
   );
}
