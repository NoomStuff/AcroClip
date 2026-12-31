import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { AlertCircle, ChevronDown, TriangleAlert, X } from "lucide-react";
import { useNotifications, type NotificationEntry, type NotificationTone } from "./notifications";
import { fadeOut, flyFromChip, glide } from "./notification-motion";
import { focusNotifications, putAway, throwOut } from "./notification-actions";
import { NotificationMenu, type MenuFor } from "./NotificationMenu";
import { useThrow, type Aim, type Vector } from "./throw";
import { age } from "./format";
import { Button, IconButton } from "./ui";

const SHOWN_MS = 6500;
/** What's left to read after someone looked away again. */
const LEAST_MS = 1500;
const MAX_TOASTS = 3;

export function NotificationIcon({ tone, size }: { tone: NotificationTone; size: number }) {
   return tone === "error" ? <AlertCircle size={size} /> : <TriangleAlert size={size} />;
}

export const NotificationToast = memo(function NotificationToast() {
   const { entries, open } = useNotifications();
   const stack = useRef<HTMLDivElement>(null);
   const scroll = useRef<HTMLDivElement>(null);
   const scrolled = useRef(0);
   const list = useRef<HTMLDivElement>(null);
   const places = useRef({ stack: new Map<string, Vector>(), list: new Map<string, Vector>() });
   const [menu, setMenu] = useState<MenuFor>();
   const closeMenu = useCallback(() => setMenu(undefined), []);
   const opened = entries.filter((entry) => open.includes(entry.id));
   const arrived = entries.filter((entry) => entry.phase === "toast");
   const shown = [...arrived, ...opened].reverse();
   // The oldest makes room for a new one by going to its chip early.
   const surplus = arrived[MAX_TOASTS];
   useLayoutEffect(() => {
      if (surplus) queueMicrotask(() => putAway([surplus]));
   }, [surplus]);
   useLayoutEffect(() => {
      if (stack.current) glide(stack.current, places.current.stack, (element) => element.dataset["glide"]);
      if (!scroll.current || !list.current) return;
      const { scrollTop } = scroll.current;
      glide(list.current, places.current.list, (element) => element.dataset["toastId"], scrollTop - scrolled.current);
      scrolled.current = scrollTop;
   });
   useEffect(() => {
      const key = (event: KeyboardEvent) => {
         if (event.key !== "F6" || event.defaultPrevented || document.querySelector('[role="dialog"]')) return;
         if (focusNotifications()) event.preventDefault();
      };
      window.addEventListener("keydown", key);
      return () => window.removeEventListener("keydown", key);
   }, []);
   const openedKey = opened.map((entry) => entry.id).join(" ");
   const latest = useRef(opened);
   latest.current = opened;
   useEffect(() => {
      if (!openedKey) return;
      const outside = (event: PointerEvent) => {
         if (event.target instanceof Element && !event.target.closest(".toast-stack, .notification-area, .menu")) putAway(latest.current);
      };
      document.addEventListener("pointerdown", outside);
      return () => document.removeEventListener("pointerdown", outside);
   }, [openedKey]);
   return (
      <>
         <div className="toast-stack" ref={stack}>
            {opened.length > 1 && (
               <button className="toast-dismiss-all" data-glide="all" onClick={() => throwOut([...shown].reverse().map((entry) => entry.id))}>
                  Dismiss all
               </button>
            )}
            {shown.length > 0 && (
               <div className="toast-scroll" ref={scroll} onScroll={(event) => (scrolled.current = event.currentTarget.scrollTop)}>
                  <div className="toast-bleed">
                     <div className="toast-list" ref={list}>
                        {shown.map((entry) => (
                           <Toast
                              key={entry.id}
                              entry={entry}
                              opened={opened.includes(entry)}
                              first={entry === opened[0]}
                              menuOpen={menu?.entries[0] === entry}
                              showMenu={setMenu}
                           />
                        ))}
                     </div>
                  </div>
               </div>
            )}
         </div>
         <NotificationMenu target={menu} close={closeMenu} />
      </>
   );
});

/** Counts down only while nobody is reading or holding the card, and goes on where it stopped. */
function useCountdown(running: boolean, done: () => void) {
   const left = useRef(SHOWN_MS);
   const latest = useRef(done);
   latest.current = done;
   useEffect(() => {
      if (!running) return;
      const start = performance.now();
      const timer = window.setTimeout(() => latest.current(), left.current);
      return () => {
         window.clearTimeout(timer);
         left.current = Math.max(LEAST_MS, left.current - (performance.now() - start));
      };
   }, [running]);
}

interface ToastProps {
   entry: NotificationEntry;
   opened: boolean;
   /** The newest opened card takes the keyboard. */
   first: boolean;
   menuOpen: boolean;
   showMenu: (menu: MenuFor) => void;
}

function Toast({ entry, opened, first, menuOpen, showMenu }: ToastProps) {
   const { id, tone, source } = entry;
   const element = useRef<HTMLDivElement>(null);
   const [reading, setReading] = useState(false);
   const [held, setHeld] = useState(false);
   const [aim, setAim] = useState<Aim | null>(null);
   const away = (speed?: Vector) => putAway([entry], speed);
   const start = useThrow(element, {
      onThrow: (side, speed) => (side === "left" ? throwOut([id], speed) : away(speed)),
      onTap: () => away(),
      onAim: setAim,
      onHold: setHeld,
   });
   useCountdown(!opened && !reading && !held && !menuOpen, away);

   useLayoutEffect(() => {
      const card = element.current;
      if (!card) return;
      if (opened && first) card.focus({ preventScroll: true });
      flyFromChip(card, id, source);
      return () => fadeOut(card);
      // Only how it came up counts.
   }, []); // eslint-disable-line react-hooks/exhaustive-deps

   const keys = (event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      if (event.key === "Escape" || event.key === "ArrowRight" || (event.key === "Enter" && event.target === event.currentTarget)) away();
      else if (event.key === "Delete" || event.key === "ArrowLeft") throwOut([id]);
      else return;
      event.preventDefault();
      focusNotifications(id);
   };
   return (
      <div
         ref={element}
         data-toast-id={id}
         data-aim={aim ?? undefined}
         className={`toast toast-surface ${tone}`}
         role="alert"
         aria-keyshortcuts="F6"
         tabIndex={0}
         onPointerDown={start}
         onKeyDown={keys}
         onMouseEnter={() => setReading(true)}
         onMouseLeave={() => setReading(false)}
         onFocus={() => setReading(true)}
         onBlur={() => setReading(false)}
         onContextMenu={(event) => {
            event.preventDefault();
            showMenu({ entries: [entry], request: { left: event.clientX, top: event.clientY, restoreFocus: event.currentTarget } });
         }}
      >
         <span className="toast-icon" key={aim}>
            {aim === "left" ? <X size={16} /> : aim === "right" ? <ChevronDown size={16} /> : <NotificationIcon tone={tone} size={16} />}
         </span>
         <div className="toast-text">
            <strong>{entry.title}</strong>
            {entry.detail && <p>{entry.detail}</p>}
         </div>
         {opened && !entry.condition && <time>{age(entry.createdAt)}</time>}
         {entry.action && (
            <Button
               className="toast-action"
               onClick={() => {
                  window.dispatchEvent(new CustomEvent(entry.action!.event));
                  away();
               }}
            >
               {entry.action.label}
            </Button>
         )}
         <IconButton label="Dismiss" onClick={() => throwOut([id])}>
            <X size={14} />
         </IconButton>
      </div>
   );
}
