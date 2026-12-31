import { ChevronDown } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { chipGroups, useNotifications, type NotificationEntry, type NotificationTone } from "./notifications";
import { toggleOpen } from "./notification-actions";
import { chipTargets, fadeOut, glide, popIn } from "./notification-motion";
import { NotificationMenu, type MenuFor } from "./NotificationMenu";
import { NotificationIcon } from "./NotificationToast";

const toneNames: Record<NotificationTone, string> = { error: "errors", warning: "warnings" };

export function NotificationChips({ onLayout }: { onLayout: () => void }) {
   const { entries, open } = useNotifications();
   const groups = chipGroups(entries);
   const [menu, setMenu] = useState<MenuFor>();
   const closeMenu = useCallback(() => setMenu(undefined), []);
   const area = useRef<HTMLDivElement>(null);
   const places = useRef(new Map<string, { x: number; y: number }>());
   useLayoutEffect(() => {
      chipTargets.clear();
      const element = area.current;
      if (!element) return;
      const origin = element.getBoundingClientRect();
      for (const chip of Array.from(element.querySelectorAll<HTMLElement>(".notification-chip"))) {
         const tone = chip.dataset["tone"] as NotificationTone;
         chipTargets.set(tone, new DOMRect(origin.left + chip.offsetLeft, origin.top + chip.offsetTop, chip.offsetWidth, chip.offsetHeight));
         if (!places.current.has(tone) && !chip.classList.contains("awaiting")) popIn(chip);
      }
      glide(element, places.current, (child) => child.dataset["tone"]);
   });
   useLayoutEffect(onLayout);
   return (
      <>
         {groups.length > 0 && (
            <div className="notification-area" ref={area} data-slot="notifications">
               {[...groups].reverse().map(({ tone, entries: group }) => (
                  <NotificationChip key={tone} tone={tone} entries={group} open={open} primary={tone === groups[0]!.tone} showMenu={setMenu} />
               ))}
            </div>
         )}
         <NotificationMenu target={menu} close={closeMenu} />
      </>
   );
}

interface NotificationChipProps {
   tone: NotificationTone;
   entries: readonly NotificationEntry[];
   open: readonly number[];
   primary: boolean;
   showMenu: (menu: MenuFor) => void;
}

function NotificationChip({ tone, entries, open, primary, showMenu }: NotificationChipProps) {
   const element = useRef<HTMLDivElement>(null);
   useLayoutEffect(() => {
      const chip = element.current;
      return () => {
         if (chip) fadeOut(chip);
      };
   }, []);
   const newest = entries[0]!;
   const shown = open.includes(newest.id);
   const allShown = shown && open.length > 1;
   const ids = entries.map((entry) => entry.id);
   return (
      <div
         ref={element}
         className={`notification-chip${primary ? " primary" : ""}`}
         data-tone={tone}
         data-notification-chip={ids.join(" ")}
         onContextMenu={(event) => {
            event.preventDefault();
            const restoreFocus = event.currentTarget.querySelector("button")!;
            showMenu({ entries, request: { left: event.clientX, top: event.clientY, restoreFocus } });
         }}
      >
         <button
            className={`notification-chip-main${shown ? " holding" : ""}`}
            data-tooltip={shown ? undefined : newest.detail ? `${newest.title}. ${newest.detail}` : newest.title}
            aria-label={`Notification: ${newest.title}`}
            aria-expanded={shown}
            onClick={() => toggleOpen(shown ? open : [newest.id])}
         >
            <NotificationIcon tone={tone} size={12} />
            <span className="truncate">{newest.title}</span>
            <ChevronDown className="notification-chip-collapse" size={13} aria-hidden="true" />
         </button>
         {entries.length > 1 && (
            <button
               className="notification-chip-count"
               aria-label={`Show all ${entries.length} ${toneNames[tone]}`}
               aria-expanded={allShown}
               onClick={() => toggleOpen(allShown ? open : ids)}
            >
               <span key={entries.length} className="tabular">
                  +{entries.length - 1}
               </span>
            </button>
         )}
      </div>
   );
}
