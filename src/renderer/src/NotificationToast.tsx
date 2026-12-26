import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AlertCircle, Check, Trash2, TriangleAlert, Undo2, X } from "lucide-react";
import { closeOpen, dismiss, expire, useNotifications, type NotificationEntry, type NotificationTone } from "./notifications";
import { flyFromChip, flyToChip, glide, leave } from "./notification-motion";
import { api } from "./desktop";
import { Button, IconButton } from "./ui";

const NOTICE_MS = 4000;
const ERROR_MS = 6500;
// A moment shorter than the main process waits, so the button never outlives the chance.
const UNDO_MS = 7500;
const MAX_TOASTS = 3;

export function NotificationIcon({ tone, size }: { tone: NotificationTone; size: number }) {
   if (tone === "error") return <AlertCircle size={size} />;
   if (tone === "warning") return <TriangleAlert size={size} />;
   return <Check size={size} />;
}

export const NotificationToast = memo(function NotificationToast() {
   const { entries, open } = useNotifications();
   const stack = useRef<HTMLDivElement>(null);
   const places = useRef(new Map<string, { x: number; y: number }>());
   const pinned = open !== null ? entries.find((entry) => entry.id === open) : undefined;
   const live = entries.filter((entry) => entry.phase === "toast").slice(0, MAX_TOASTS);
   const shown = [...(pinned ? [pinned] : []), ...live].reverse();
   useLayoutEffect(() => {
      if (stack.current) glide(stack.current, places.current, (element) => element.dataset["toastId"]);
   });
   return (
      <div className="toast-stack" ref={stack}>
         {shown.map((entry) => (
            <Toast key={entry.id} entry={entry} pinned={entry === pinned} />
         ))}
      </div>
   );
});

function Toast({ entry, pinned }: { entry: NotificationEntry; pinned: boolean }) {
   const element = useRef<HTMLDivElement>(null);
   const [hovering, setHovering] = useState(false);
   const counting = !pinned && (!hovering || !!entry.undo);
   const { undo } = entry;
   const duration = undo ? UNDO_MS : entry.tone === "success" ? NOTICE_MS : ERROR_MS;

   const undoDelete = useCallback(() => {
      leave(element.current, () => dismiss(entry.id));
      void api.undoDelete().catch(() => undefined);
   }, [entry.id]);
   useEffect(() => {
      if (!undo || pinned) return;
      // Focus often returns to the search field after a delete. Once someone types, undo is for their text again.
      let typed = false;
      const input = () => (typed = true);
      const key = (event: KeyboardEvent) => {
         if (typed || event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== "z") return;
         event.preventDefault();
         undoDelete();
      };
      window.addEventListener("input", input);
      window.addEventListener("keydown", key);
      return () => {
         window.removeEventListener("input", input);
         window.removeEventListener("keydown", key);
      };
   }, [undo, pinned, undoDelete]);

   useEffect(() => {
      if (!counting) return;
      const timer = window.setTimeout(() => {
         if (entry.chip) flyToChip(element.current, entry.id, entry.tone, () => expire(entry.id));
         else leave(element.current, () => expire(entry.id));
      }, duration);
      return () => window.clearTimeout(timer);
   }, [counting, duration, entry.id, entry.chip, entry.tone]);

   useLayoutEffect(() => {
      if (pinned && element.current) flyFromChip(element.current, entry.id);
   }, [pinned, entry.id]);

   return (
      <div
         ref={element}
         data-toast-id={entry.id}
         className={`toast toast-surface ${entry.tone}${pinned ? " pinned" : ""}`}
         role={entry.tone === "success" ? "status" : "alert"}
         onMouseEnter={() => setHovering(true)}
         onMouseLeave={() => setHovering(false)}
      >
         <span className="toast-icon">{undo ? <Trash2 size={15} /> : <NotificationIcon tone={entry.tone} size={15} />}</span>
         <div className="toast-text">
            <strong>{entry.title}</strong>
            {entry.detail && <p>{entry.detail}</p>}
         </div>
         {undo && (
            <IconButton label="Undo" className="toast-undo" onClick={undoDelete}>
               <Undo2 size={16} />
            </IconButton>
         )}
         {entry.action && (
            <Button
               className="toast-action"
               onClick={() => {
                  window.dispatchEvent(new CustomEvent(entry.action!.event));
                  leave(element.current, () => (pinned ? closeOpen() : expire(entry.id)));
               }}
            >
               {entry.action.label}
            </Button>
         )}
         <IconButton label="Dismiss" onClick={() => leave(element.current, () => dismiss(entry.id))}>
            <X size={14} />
         </IconButton>
         {!pinned && (
            <span key={counting ? "run" : "hold"} className={`toast-timer${counting ? "" : " held"}`} style={{ animationDuration: `${duration}ms` }} />
         )}
      </div>
   );
}
