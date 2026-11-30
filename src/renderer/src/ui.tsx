import { FieldDescription } from "./field-accessibility";
import { Children, Fragment, isValidElement, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ButtonHTMLAttributes, InputHTMLAttributes, KeyboardEvent as ReactKeyboardEvent, ReactNode, Ref } from "react";
import { Check, LoaderCircle, Search, X } from "lucide-react";

import { SelectionIndicator } from "./SelectionIndicator";
import { DropdownSelect } from "./DropdownSelect";
import { menuPosition } from "./menu-position";
import { createSubmenuCoordinator, MenuFamilyContext } from "./MenuSubmenu";
import { useMenuHighlight } from "./MenuHighlight";
import { selectionBounce } from "./value-kick";
export { MenuSubmenu, MenuCheckboxItem, MenuRadioGroup, MenuRadioItem } from "./MenuSubmenu";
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
   label: string;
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
         <span className="context-header-label">{label}</span>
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
   // Sized to sit in a settings row next to other row controls.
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
/** How far the pressed thumb travels between off and on, in px. Matches ui.css: a 40px switch, 3px inset, 22px pressed thumb. */
const switchTravel = 12;
/** Dragging past either end gives this much at most, so the thumb feels held rather than stuck. */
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
         // Dragging the thumb sets whichever side it is released past. A plain press still toggles.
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
            // A click that wobbles a few pixels is still a click. Below this the release toggles like any press.
            if (!current.moved && Math.abs(offset) < 8) return;
            current.moved = true;
            current.position = current.from + offset;
            const on = current.position > switchTravel / 2;
            // Crossing the middle gives the thumb a small pop, like a detent.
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
/** A tickbox drawn like the switches: a dark slot that fills with the accent. Place it inside its label. */
export function Checkbox({
   checked,
   onChange,
   danger = false,
   ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "checked" | "onChange"> & {
   checked: boolean;
   onChange: (checked: boolean) => void;
   /** Ticking marks something for removal, so it fills red. */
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
/** The one search field: a pill on the page that lifts on focus, with a clear button once there's text. */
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
   /** Floats over a list instead of taking its place, so what the list drops fades out where it was. */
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
export interface ContextMenuRequest {
   left: number;
   top: number;
   restoreFocus: HTMLElement;
}
/** A menu behind a button. Without a trigger it has no button, and only a context request opens it, like right-clicking what it belongs to. */
export function Menu({
   trigger,
   children,
   label,
   title,
   className = "",
   columns = 1,
   contextRequest,
   onContextClose,
}: {
   trigger?: ReactNode;
   children: ReactNode;
   label: string;
   // The trigger's tooltip, when it should say more than its name, such as the current choice.
   title?: string | undefined;
   className?: string;
   columns?: number;
   contextRequest?: ContextMenuRequest | undefined;
   onContextClose?: (() => void) | undefined;
}) {
   const [phase, setPhase] = useState<"closed" | "open" | "closing">("closed");
   const familyId = useId();
   const [submenus] = useState(createSubmenuCoordinator);
   const belongsToFamily = useCallback(
      (target: EventTarget | null) => target instanceof Element && target.closest<HTMLElement>("[data-menu-family]")?.dataset["menuFamily"] === familyId,
      [familyId]
   );
   const open = phase === "open";
   const highlight = useMenuHighlight();
   const clearHighlight = highlight.clear;
   useEffect(() => {
      if (phase === "closed") clearHighlight();
   }, [phase, clearHighlight]);
   const [contextAnchor, setContextAnchor] = useState<ContextMenuRequest | null>(null);
   const contextClose = useRef(onContextClose);
   contextClose.current = onContextClose;
   const dismiss = useCallback(() => {
      setPhase((current) => (current === "closed" ? current : "closing"));
   }, []);
   const latestRequest = useRef(contextRequest);
   latestRequest.current = contextRequest;
   const finishClosing = useCallback(() => {
      // Asked for again while closing. The old close must not cancel the new request, which is about to reopen the menu.
      if (latestRequest.current && latestRequest.current !== contextAnchor) return;
      setPhase((current) => (current === "closing" ? "closed" : current));
      if (contextAnchor) contextClose.current?.();
   }, [contextAnchor]);
   useEffect(() => {
      if (phase !== "closing") return;
      const timer = window.setTimeout(finishClosing, 150);
      return () => window.clearTimeout(timer);
   }, [phase, finishClosing]);
   useEffect(() => {
      if (contextRequest) {
         setContextAnchor(contextRequest);
         setPhase("open");
      } else {
         dismiss();
      }
   }, [contextRequest, dismiss]);
   const ref = useRef<HTMLDivElement>(null);
   const menu = useRef<HTMLDivElement>(null);
   const [position, setPosition] = useState({ top: 0, left: 0, transformOrigin: "top right" });
   useLayoutEffect(() => {
      if (!open || !ref.current || !menu.current) return;
      const place = () => {
         if (!ref.current || !menu.current) return;
         const anchor = ref.current.getBoundingClientRect();
         const width = menu.current.offsetWidth;
         const height = menu.current.offsetHeight;
         setPosition(menuPosition(anchor, { width, height }, { width: window.innerWidth, height: window.innerHeight }, contextAnchor));
      };
      place();
      menu.current.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
      // A trigger can scroll into view before its click, with the scroll event
      // delivered after the menu opens. Only dismiss for a subsequent change.
      const scrollPositions = new Map<Element, { top: number; left: number }>();
      for (let node: Element | null = ref.current; node; node = node.parentElement) {
         scrollPositions.set(node, { top: node.scrollTop, left: node.scrollLeft });
      }
      if (document.scrollingElement) {
         const node = document.scrollingElement;
         scrollPositions.set(node, { top: node.scrollTop, left: node.scrollLeft });
      }
      const scroll = (event: Event) => {
         if (belongsToFamily(event.target)) return;
         const target = event.target === document ? document.scrollingElement : event.target;
         const previous = target instanceof Element ? scrollPositions.get(target) : undefined;
         if (target instanceof Element && previous?.top === target.scrollTop && previous.left === target.scrollLeft) return;
         dismiss();
      };
      window.addEventListener("resize", place);
      window.addEventListener("scroll", scroll, true);
      const observer = new ResizeObserver(place);
      observer.observe(menu.current);
      observer.observe(ref.current);
      return () => {
         observer.disconnect();
         window.removeEventListener("resize", place);
         window.removeEventListener("scroll", scroll, true);
      };
   }, [open, contextAnchor, dismiss, belongsToFamily]);
   const restoreFocus = useCallback(
      () => (contextAnchor?.restoreFocus.isConnected ? contextAnchor.restoreFocus : ref.current?.querySelector("button"))?.focus({ preventScroll: true }),
      [contextAnchor]
   );
   useEffect(() => {
      if (!open) return;
      const close = (event: PointerEvent) => {
         if (!ref.current?.contains(event.target as Node) && !belongsToFamily(event.target)) dismiss();
      };
      const key = (event: KeyboardEvent) => {
         if (event.key === "Escape") {
            dismiss();
            restoreFocus();
         }
      };
      window.addEventListener("pointerdown", close);
      window.addEventListener("keydown", key);
      return () => {
         window.removeEventListener("pointerdown", close);
         window.removeEventListener("keydown", key);
      };
   }, [open, restoreFocus, dismiss, belongsToFamily]);
   return (
      <div className={`menu-wrap ${trigger === undefined ? "menu-context-only" : ""} ${className}`} ref={ref}>
         {trigger !== undefined && (
            <IconButton
               label={label}
               title={title}
               aria-expanded={open}
               aria-haspopup="menu"
               onClick={() => {
                  setContextAnchor(null);
                  if (open) dismiss();
                  else setPhase("open");
               }}
               onKeyDown={(event) => {
                  if (event.key === "ArrowDown") {
                     event.preventDefault();
                     setContextAnchor(null);
                     setPhase("open");
                  }
               }}
            >
               {trigger}
            </IconButton>
         )}
         {phase !== "closed" &&
            createPortal(
               <div
                  ref={menu}
                  className={`menu floating-menu ${className ? `${className}-popup` : ""}`}
                  style={position}
                  role="menu"
                  data-menu-family={familyId}
                  aria-label={label}
                  aria-hidden={!open}
                  inert={!open}
                  data-closing={phase === "closing" ? true : undefined}
                  {...highlight.handlers}
                  onAnimationEnd={(event) => {
                     if (phase === "closing" && event.target === event.currentTarget) finishClosing();
                  }}
                  onClick={(event) => {
                     dismiss();
                     restoreFocus();
                     // Picking an option pops the trigger, like a dropdown taking its choice.
                     if (!contextAnchor && event.target instanceof Element && event.target.closest('[role="menuitemradio"], [role="menuitemcheckbox"]'))
                        selectionBounce(ref.current?.querySelector("button"));
                  }}
                  onKeyDown={(event) => {
                     if (event.key === "Tab") {
                        // Restore the anchor so Tab continues in the original document order.
                        dismiss();
                        restoreFocus();
                        return;
                     }
                     if (event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();
                        dismiss();
                        restoreFocus();
                        return;
                     }
                     if (!["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                     event.preventDefault();
                     event.stopPropagation();
                     const items = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
                     const index = items.indexOf(document.activeElement as HTMLButtonElement);
                     const next =
                        event.key === "Home"
                           ? 0
                           : event.key === "End"
                             ? items.length - 1
                             : (index +
                                  (event.key === "ArrowDown" ? columns : event.key === "ArrowUp" ? -columns : event.key === "ArrowRight" ? 1 : -1) +
                                  items.length) %
                               items.length;
                     items[next]?.focus();
                  }}
               >
                  {highlight.highlight}
                  <MenuFamilyContext.Provider value={{ id: familyId, closing: !open, dismiss, submenus }}>{children}</MenuFamilyContext.Provider>
               </div>,
               document.fullscreenElement ?? document.body
            )}
      </div>
   );
}
export function MenuItem({
   children,
   onClick,
   danger = false,
   disabled = false,
   separated = danger,
}: {
   children: ReactNode;
   onClick: () => void;
   danger?: boolean;
   disabled?: boolean;
   // Destructive items start their own group unless they share one.
   separated?: boolean;
}) {
   return (
      <>
         {separated && <div className="menu-separator" role="separator" />}
         <button role="menuitem" tabIndex={-1} className={danger ? "danger" : ""} onClick={onClick} disabled={disabled}>
            {children}
         </button>
      </>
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
