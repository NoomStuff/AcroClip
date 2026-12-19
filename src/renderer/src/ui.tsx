import { FieldDescription } from "./field-accessibility";
import { Children, Fragment, isValidElement, useId, useRef } from "react";
import type { ButtonHTMLAttributes, InputHTMLAttributes, KeyboardEvent as ReactKeyboardEvent, ReactNode, Ref } from "react";
import { Check, LoaderCircle, Search, X } from "lucide-react";

import { SelectionIndicator } from "./SelectionIndicator";
import { DropdownSelect } from "./DropdownSelect";
export { NumberInput } from "./Stepper";
import type { DropdownOption } from "./DropdownSelect";

export function HeaderActions({ children, className = "" }: { children: ReactNode; className?: string }) {
   return <div className={`header-actions ${className}`}>{children}</div>;
}
export function ContextHeader({
   label,
   title,
   icon,
   actions,
   onTitleClick,
   hint,
   className = "",
   status = false,
}: {
   label?: string;
   title: string;
   icon: ReactNode;
   actions?: ReactNode;
   onTitleClick?: () => void;
   hint?: string;
   className?: string;
   status?: boolean;
}) {
   const content = (
      <>
         {icon}
         <span>{title}</span>
      </>
   );
   return (
      <div
         className={`context-header ${actions ? "action-header" : ""} ${className}`}
         data-has-actions={!!actions || undefined}
         role={status ? "status" : undefined}
      >
         {label && <span className="context-header-label">{label}</span>}
         {onTitleClick ? (
            <button className="context-header-title" data-tooltip={hint ?? title} data-tooltip-overflow={hint ? undefined : ""} onClick={onTitleClick}>
               {content}
            </button>
         ) : (
            <div className="context-header-title" data-tooltip={hint ?? title} data-tooltip-overflow={hint ? undefined : ""}>
               {content}
            </div>
         )}
         {actions && <HeaderActions className="context-header-actions">{actions}</HeaderActions>}
      </div>
   );
}

export function Button({
   children,
   className = "",
   busy = false,
   busyIndicator = "spinner",
   progress,
   ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { busy?: boolean; busyIndicator?: "spinner" | "content"; progress?: number }) {
   return (
      <button {...props} disabled={props.disabled || busy} className={`button ${className}`} data-progress={progress} aria-busy={busy || undefined}>
         {progress !== undefined && <span className="button-progress" aria-hidden="true" style={{ width: `${Math.max(0, Math.min(1, progress)) * 100}%` }} />}
         {busy && busyIndicator === "spinner" && <LoaderCircle size={16} className="spin" />}
         {children}
      </button>
   );
}
export function IconButton({ children, label, title, className = "", ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
   return (
      <button type="button" {...props} data-tooltip={title ?? label} aria-label={label} className={`icon-button ${className}`}>
         {children}
      </button>
   );
}
export function Segmented<T extends string>({
   value,
   values,
   onChange,
   label,
   compact = false,
}: {
   value: T;
   values: { value: T; label: string; disabled?: boolean }[];
   onChange: (value: T) => void;
   label: string;
   compact?: boolean;
}) {
   return (
      <div className={`segmented moving-selection ${compact ? "segmented-compact" : ""}`} role="group" aria-label={label}>
         <SelectionIndicator value={value} />
         {values.map((item) => (
            <button
               key={item.value}
               className={value === item.value ? "selected" : ""}
               aria-pressed={value === item.value}
               disabled={item.disabled}
               onClick={() => onChange(item.value)}
            >
               {item.label}
            </button>
         ))}
      </div>
   );
}
// Must match ui.css: a 40px switch, 3px inset, 22px pressed thumb.
const switchTravel = 12;
const switchStretch = 4;
const rubberBand = (distance: number) => switchStretch * (1 - 1 / (distance / 12 + 1));

export function Toggle({
   checked,
   onChange,
   label,
   detail,
   disabled = false,
}: {
   checked: boolean;
   onChange: (value: boolean) => void;
   label: string;
   detail?: string;
   disabled?: boolean;
}) {
   const detailId = useId();
   const track = useRef<HTMLSpanElement>(null);
   const thumb = useRef<HTMLSpanElement>(null);
   const drag = useRef<{ pointer: number; startX: number; from: number; position: number; on: boolean; moved: boolean } | null>(null);
   // The click that follows a drag would flip the switch a second time.
   const swallowClick = useRef(false);
   const reset = () => {
      for (const element of [track.current, thumb.current]) element?.removeAttribute("style");
      track.current?.parentElement?.removeAttribute("data-dragging");
   };
   const place = (position: number, on: boolean) => {
      const switchElement = track.current,
         thumbElement = thumb.current;
      if (!switchElement || !thumbElement) return;
      const shown = position < 0 ? -rubberBand(-position) : position > switchTravel ? switchTravel + rubberBand(position - switchTravel) : position;
      switchElement.parentElement?.setAttribute("data-dragging", "");
      // Inline styles outrank the hover and checked rules. Removing them lets the usual spring carry the thumb home.
      thumbElement.style.transition = "background 150ms var(--ease)";
      thumbElement.style.width = "22px";
      thumbElement.style.transform = `translateX(${shown}px)`;
      thumbElement.style.background = on ? "#17161a" : "#d4d1da";
      switchElement.style.background = on ? "var(--accent-hover)" : "var(--slot-hover)";
   };
   return (
      <label
         className={`toggle-row ${disabled ? "disabled" : ""}`}
         onClickCapture={(event) => {
            if (!swallowClick.current) return;
            swallowClick.current = false;
            event.preventDefault();
         }}
         onPointerDown={(event) => {
            const bounds = track.current?.getBoundingClientRect();
            if (disabled || event.button !== 0 || !bounds) return;
            const slop = 6;
            if (
               event.clientX < bounds.left - slop ||
               event.clientX > bounds.right + slop ||
               event.clientY < bounds.top - slop ||
               event.clientY > bounds.bottom + slop
            )
               return;
            swallowClick.current = false;
            event.currentTarget.setPointerCapture(event.pointerId);
            const from = checked ? switchTravel : 0;
            drag.current = { pointer: event.pointerId, startX: event.clientX, from, position: from, on: checked, moved: false };
         }}
         onPointerMove={(event) => {
            const current = drag.current;
            if (!current || current.pointer !== event.pointerId) return;
            const offset = event.clientX - current.startX;
            if (!current.moved && Math.abs(offset) < 8) return;
            current.moved = true;
            current.position = current.from + offset;
            const on = current.position > switchTravel / 2;
            if (on !== current.on && !matchMedia("(prefers-reduced-motion: reduce)").matches)
               thumb.current?.animate([{ scale: 1 }, { scale: 1.14 }, { scale: 1 }], { duration: 220, easing: "ease-out" });
            current.on = on;
            place(current.position, on);
         }}
         onPointerUp={(event) => {
            const current = drag.current;
            if (!current || current.pointer !== event.pointerId) return;
            drag.current = null;
            reset();
            if (!current.moved) return;
            swallowClick.current = true;
            // A release without a click, such as outside the window, must not eat the next real click.
            setTimeout(() => (swallowClick.current = false));
            if (current.on !== checked) onChange(current.on);
         }}
         onPointerCancel={() => {
            drag.current = null;
            reset();
         }}
      >
         <span>
            <span className="field-label">{label}</span>
            {detail && (
               <span className="field-detail" id={detailId}>
                  {detail}
               </span>
            )}
         </span>
         <input
            type="checkbox"
            aria-label={label}
            aria-describedby={detail ? detailId : undefined}
            checked={checked}
            onChange={(event) => onChange(event.target.checked)}
            disabled={disabled}
         />
         <span className="switch" aria-hidden="true" ref={track}>
            <span className="switch-thumb" ref={thumb} />
         </span>
      </label>
   );
}
export function Checkbox({
   checked,
   onChange,
   danger = false,
   ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "checked" | "onChange"> & {
   checked: boolean;
   onChange: (checked: boolean) => void;
   danger?: boolean;
}) {
   return (
      <>
         <input {...props} type="checkbox" className="checkbox-input" checked={checked} onChange={(event) => onChange(event.target.checked)} />
         <span className={`checkbox${danger ? " danger" : ""}`} aria-hidden="true">
            <Check size={13} strokeWidth={3.2} />
         </span>
      </>
   );
}
export function Field({ label, detail, children, stacked = false }: { label: string; detail?: string; children: ReactNode; stacked?: boolean }) {
   const labelId = useId();
   const detailId = useId();
   return (
      <FieldDescription.Provider value={detail ? detailId : undefined}>
         <div className={`field ${stacked ? "field-stacked" : ""}`} role="group" aria-labelledby={labelId}>
            <div>
               <span className="field-label" id={labelId}>
                  {label}
               </span>
               {detail && (
                  <p className="field-detail" id={detailId}>
                     {detail}
                  </p>
               )}
            </div>
            <div className="field-control">{children}</div>
         </div>
      </FieldDescription.Provider>
   );
}
export function SearchInput({
   label,
   placeholder = label,
   value,
   onChange,
   inputRef,
   onKeyDown,
   className = "",
}: {
   label: string;
   placeholder?: string;
   value: string;
   onChange: (value: string) => void;
   inputRef?: Ref<HTMLInputElement>;
   onKeyDown?: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
   className?: string;
}) {
   return (
      <div className={`search-input ${className}`}>
         <Search size={16} aria-hidden="true" />
         <input
            ref={inputRef}
            aria-label={label}
            spellCheck={false}
            placeholder={placeholder}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            {...(onKeyDown ? { onKeyDown } : {})}
         />
         {value && (
            <IconButton label="Clear search" onClick={() => onChange("")}>
               <X size={13} />
            </IconButton>
         )}
      </div>
   );
}
export function Empty({
   icon,
   title,
   detail,
   children,
   floating = false,
}: {
   icon: ReactNode;
   title: string;
   detail?: string;
   children?: ReactNode;
   floating?: boolean;
}) {
   return (
      <div className={`empty${floating ? " empty-floating" : ""}`}>
         <div className="empty-icon">{icon}</div>
         <h2>{title}</h2>
         {detail && <p>{detail}</p>}
         {children}
      </div>
   );
}
export function Select({
   value,
   onChange,
   label,
   children,
   disabled = false,
   className = "",
}: {
   value: string;
   onChange: (value: string) => void;
   label: string;
   children: ReactNode;
   disabled?: boolean;
   className?: string;
}) {
   const options: DropdownOption[] = [];
   const collect = (nodes: ReactNode) =>
      Children.forEach(nodes, (child) => {
         if (!isValidElement<{ value?: string | number; disabled?: boolean; children?: ReactNode }>(child)) return;
         if (child.type === Fragment) collect(child.props.children);
         else if (child.type === "option")
            options.push({
               value: String(child.props.value ?? ""),
               label: Children.toArray(child.props.children).join(""),
               ...(child.props.disabled === undefined ? {} : { disabled: child.props.disabled }),
            });
      });
   collect(children);
   return <DropdownSelect value={value} onChange={onChange} label={label} options={options} disabled={disabled} className={className} />;
}
