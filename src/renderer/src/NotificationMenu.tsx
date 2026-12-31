import { Copy, PanelBottomClose, SquareArrowOutUpRight, X } from "lucide-react";
import { Menu, MenuItem, type ContextMenuRequest } from "./Menu";
import { dismiss, useNotifications, type NotificationEntry } from "./notifications";
import { putAway, throwOut, toggleOpen } from "./notification-actions";

export interface MenuFor {
   /** The first is the one the menu is about. */
   entries: readonly NotificationEntry[];
   request: ContextMenuRequest;
}

export function NotificationMenu({ target, close }: { target: MenuFor | undefined; close: () => void }) {
   const { open } = useNotifications();
   const entry = target?.entries[0];
   const card = entry && (entry.phase === "toast" || open.includes(entry.id));
   const ids = target?.entries.map(({ id }) => id) ?? [];
   return (
      <Menu label="Notification" className="notification-menu" contextRequest={target?.request} onContextClose={close}>
         {entry && (
            <>
               <MenuItem onClick={() => void navigator.clipboard.writeText([entry.title, entry.detail].filter(Boolean).join(". "))}>
                  <Copy size={15} />
                  Copy text
               </MenuItem>
               {card ? (
                  <MenuItem onClick={() => putAway([entry])}>
                     <PanelBottomClose size={15} />
                     Minimize
                  </MenuItem>
               ) : (
                  <MenuItem onClick={() => toggleOpen([entry.id])}>
                     <SquareArrowOutUpRight size={15} />
                     Open
                  </MenuItem>
               )}
               <MenuItem onClick={() => (card ? throwOut([entry.id]) : dismiss(...ids))}>
                  <X size={15} />
                  {ids.length > 1 ? `Dismiss all ${ids.length}` : "Dismiss"}
               </MenuItem>
            </>
         )}
      </Menu>
   );
}
