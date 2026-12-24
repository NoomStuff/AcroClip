import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ReactNode } from "react";
import { menuPosition } from "./menu-position";
import { createSubmenuCoordinator, MenuFamilyContext } from "./MenuSubmenu";
import { useMenuHighlight } from "./MenuHighlight";
import { IconButton } from "./ui";
import { selectionBounce } from "./value-kick";

export interface ContextMenuRequest {
   left: number;
   top: number;
   restoreFocus: HTMLElement;
}
export function Menu({
   trigger,
   children,
   label,
   title,
   className = "",
   columns = 1,
   contextRequest,
   onContextClose,
   onOpenChange,
}: {
   trigger?: ReactNode;
   children: ReactNode;
   label: string;
   title?: string | undefined;
   className?: string;
   columns?: number;
   contextRequest?: ContextMenuRequest | undefined;
   onContextClose?: (() => void) | undefined;
   /** Stays true until the closing animation is done. */
   onOpenChange?: ((open: boolean) => void) | undefined;
}) {
   const [phase, setPhase] = useState<"closed" | "open" | "closing">("closed");
   const familyId = useId();
   const [submenus] = useState(createSubmenuCoordinator);
   const belongsToFamily = useCallback(
      (target: EventTarget | null) => target instanceof Element && target.closest<HTMLElement>("[data-menu-family]")?.dataset["menuFamily"] === familyId,
      [familyId]
   );
   const open = phase === "open";
   const present = phase !== "closed";
   useEffect(() => onOpenChange?.(present), [present, onOpenChange]);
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
                  className={`menu ${className ? `${className}-popup` : ""}`}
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
                     if (!contextAnchor && event.target instanceof Element && event.target.closest('[role="menuitemradio"], [role="menuitemcheckbox"]'))
                        selectionBounce(ref.current?.querySelector("button"));
                  }}
                  onKeyDown={(event) => {
                     if (event.key === "Tab") {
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
