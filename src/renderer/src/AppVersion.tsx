import { Check, Download, ExternalLink, FolderOpen, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import type { UpdateState } from "../../shared/types";
import { api } from "./desktop";
import type { Run } from "./desktop";
import { MotionList } from "./MotionList";
import { Button, IconButton } from "./ui";
import { updateAction, updateDownloading, updateDownloadLabel } from "./update-action";

const actionIcons = { installUpdate: RefreshCw, downloadUpdate: Download, revealUpdate: FolderOpen, openUpdateRelease: ExternalLink };
type UpdateRow = { id: "status"; text: string } | { id: "action"; action: NonNullable<ReturnType<typeof updateAction>> };

function statusText(update: UpdateState): string {
   if (updateDownloading(update)) return updateDownloadLabel(update);
   return update.state === "error" || update.state === "installing" ? update.message : "";
}

function CheckButton({ update, hidden, run }: { update: UpdateState; hidden: boolean; run: Run }) {
   const [checked, setChecked] = useState(false);
   const [turning, setTurning] = useState(false);
   const busy = updateDownloading(update) || update.state === "checking" || update.state === "installing";
   const upToDate = checked && update.state === "idle";
   if (busy && !turning) setTurning(true);
   useEffect(() => {
      if (!checked) return;
      const timer = window.setTimeout(() => setChecked(false), 2500);
      return () => window.clearTimeout(timer);
   }, [checked]);
   return (
      <IconButton
         label={upToDate ? "Up to date" : "Check for updates"}
         className={upToDate ? "up-to-date" : ""}
         inert={hidden}
         disabled={busy}
         onClick={() => void run(() => api.checkUpdate()).then(setChecked)}
      >
         {/* The turn always finishes, so the arrows don't snap back halfway. */}
         <span>
            <RefreshCw
               size={16}
               className={turning ? "spin" : undefined}
               onAnimationIteration={() => {
                  if (!busy) setTurning(false);
               }}
            />
         </span>
         <span>
            <Check size={16} />
         </span>
      </IconButton>
   );
}

export function AppVersion({ version, update, run }: { version: string; update: UpdateState; run: Run }) {
   const action = updateAction(update);
   const text = statusText(update);
   const rows: UpdateRow[] = [...(text ? [{ id: "status" as const, text }] : []), ...(action ? [{ id: "action" as const, action }] : [])];
   return (
      <footer className="app-version">
         <div>
            AcroClip {version}
            <CheckButton update={update} hidden={!!action} run={run} />
         </div>
         <MotionList items={rows}>
            {(row) => {
               if (row.id === "status") return <p>{row.text}</p>;
               const Icon = actionIcons[row.action.method];
               return (
                  <Button className="primary" onClick={() => void run(() => api[row.action.method]())}>
                     <Icon size={16} className={row.action.method === "installUpdate" ? "restart-icon" : undefined} aria-hidden="true" />
                     {row.action.label}
                  </Button>
               );
            }}
         </MotionList>
      </footer>
   );
}
