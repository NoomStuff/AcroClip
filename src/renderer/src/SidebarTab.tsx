import type { ButtonHTMLAttributes, CSSProperties, HTMLAttributes, ReactNode } from "react";
import { Eye, EyeOff } from "lucide-react";

type DataAttributes = { [attribute: `data-${string}`]: string | number | boolean | undefined };

export function SidebarTab({
   icon,
   label,
   selected,
   onSelect,
   selection = "pressed",
   count,
   after,
   actions,
   visibility,
   leading,
   tooltip,
   className = "",
   tabClassName = "",
   tabStyle,
   tabAttributes,
   rowAttributes,
}: {
   icon: ReactNode;
   label: string;
   selected: boolean;
   onSelect: () => void;
   selection?: "page" | "pressed" | "none";
   count?: ReactNode;
   after?: ReactNode;
   actions?: ReactNode;
   visibility?: { on: boolean; label: string; onToggle: () => void };
   leading?: ReactNode;
   tooltip?: string;
   className?: string;
   tabClassName?: string;
   tabStyle?: CSSProperties;
   tabAttributes?: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className" | "style" | "onClick" | "children"> & DataAttributes;
   rowAttributes?: Omit<HTMLAttributes<HTMLDivElement>, "className" | "children"> & DataAttributes;
}) {
   return (
      <div {...rowAttributes} className={`sidebar-row ${className}`}>
         {leading}
         <button
            type="button"
            data-list-control=""
            {...tabAttributes}
            className={`sidebar-item ${selected ? "selected" : ""} ${tabClassName}`}
            style={tabStyle}
            aria-pressed={selection === "pressed" ? selected : undefined}
            aria-current={selection === "page" && selected ? "page" : undefined}
            onClick={onSelect}
         >
            {visibility ? <span className="sidebar-icon-slot" aria-hidden="true" /> : icon}
            <span className="sidebar-label" data-tooltip={tooltip ?? label} data-tooltip-overflow="">
               {label}
            </span>
            {after}
            {count !== undefined && (
               <span className="count">
                  <span>{count}</span>
               </span>
            )}
         </button>
         {visibility && (
            <button
               type="button"
               className="icon-button sidebar-visibility"
               aria-label={`${visibility.on ? "Turn off" : "Turn on"} ${visibility.label}`}
               data-off={!visibility.on || undefined}
               data-tooltip={visibility.on ? "Turn off" : "Turn on"}
               onClick={visibility.onToggle}
            >
               {visibility.on ? <Eye size={15} /> : <EyeOff size={15} />}
            </button>
         )}
         {actions}
      </div>
   );
}
