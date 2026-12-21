import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Button, Checkbox, IconButton } from "./ui";

type DialogAnswer = string | boolean | string[] | null;
export type Ask = (request: Omit<DialogRequest, "resolve">) => Promise<DialogAnswer>;
interface DialogChoice {
   id: string;
   label: string;
   detail?: string;
   checked: boolean;
}
export interface DialogRequest {
   title: string;
   detail?: string;
   confirm: string;
   /** Shows what confirming does. */
   icon: LucideIcon;
   cancel?: string;
   // A second, safer way forward next to a destructive confirm, which answers "alternate".
   alternate?: string;
   initial?: string;
   choices?: DialogChoice[];
   danger?: boolean;
   resolve: (value: DialogAnswer) => void;
}
export function Dialog({ request, close }: { request: DialogRequest; close: () => void }) {
   const [value, setValue] = useState(request.initial ?? "");
   const [ticked, setTicked] = useState(() => new Set(request.choices?.filter((choice) => choice.checked).map((choice) => choice.id)));
   const blocked = (request.initial !== undefined && !value.trim()) || (request.choices !== undefined && !ticked.size);
   const cancel = () => {
      request.resolve(null);
      close();
   };
   const submit = () => {
      if (blocked) return;
      if (request.choices) request.resolve(request.choices.filter((choice) => ticked.has(choice.id)).map((choice) => choice.id));
      else request.resolve(request.initial === undefined ? true : value.trim());
      close();
   };
   const tick = (id: string, checked: boolean) =>
      setTicked((current) => {
         const next = new Set(current);
         if (checked) next.add(id);
         else next.delete(id);
         return next;
      });
   return (
      <DialogPanel title={request.title} close={cancel} className="" closeLabel="Close" initialFocus="[data-dialog-initial]">
         {request.detail && <p>{request.detail}</p>}
         <form
            onKeyDown={(event) => {
               if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
               if (!(event.target instanceof HTMLButtonElement) || !event.target.closest(".dialog-actions")) return;
               const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(".dialog-actions button:not(:disabled)")];
               const index = buttons.indexOf(event.target);
               if (index < 0) return;
               event.preventDefault();
               event.stopPropagation();
               buttons[(index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
            }}
            onSubmit={(event) => {
               event.preventDefault();
               submit();
            }}
         >
            {request.initial !== undefined && (
               <input data-dialog-initial="" aria-label={request.title} value={value} onChange={(event) => setValue(event.target.value)} maxLength={150} />
            )}
            {request.choices && (
               <fieldset className="dialog-choices rows">
                  <legend className="visually-hidden">{request.title}</legend>
                  {request.choices.map((choice, index) => (
                     <label key={choice.id} className="dialog-choice">
                        <Checkbox
                           data-dialog-initial={index === 0 ? "" : undefined}
                           danger={request.danger === true}
                           checked={ticked.has(choice.id)}
                           onChange={(checked) => tick(choice.id, checked)}
                        />
                        <span>
                           <span className="field-label">{choice.label}</span>
                           {choice.detail && <span className="field-detail">{choice.detail}</span>}
                        </span>
                     </label>
                  ))}
               </fieldset>
            )}
            <div className="dialog-actions">
               <Button type="button" onClick={cancel}>
                  {request.cancel ?? "Cancel"}
               </Button>
               {request.alternate && (
                  <Button
                     type="button"
                     className="primary"
                     onClick={() => {
                        request.resolve("alternate");
                        close();
                     }}
                  >
                     {request.alternate}
                  </Button>
               )}
               <Button
                  data-dialog-initial={request.initial === undefined && !request.choices ? "" : undefined}
                  className={request.danger ? "destructive" : "primary"}
                  disabled={blocked}
               >
                  <request.icon size={16} />
                  {request.confirm}
               </Button>
            </div>
         </form>
      </DialogPanel>
   );
}

export function DialogPanel({
   title,
   close,
   children,
   className = "",
   label,
   closeLabel,
   initialFocus,
   titleHidden = false,
   below,
}: {
   title: string;
   close: () => void;
   children: ReactNode;
   className?: string;
   label?: string;
   closeLabel?: string;
   initialFocus?: string;
   titleHidden?: boolean;
   // A second card under the panel, in the same focus trap, for content that belongs to it.
   below?: { className: string; content: ReactNode } | undefined;
}) {
   const card = useRef<HTMLDivElement>(null),
      titleId = useId();
   const backdropPointer = useRef(false);
   const backdrop = useRef<HTMLDivElement>(null);
   useLayoutEffect(() => {
      const node = backdrop.current;
      if (!node) return;
      return () => {
         if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
         const snapshot = node.cloneNode(true) as HTMLDivElement;
         const parent = node.parentElement;
         // Strict Mode replays effects without removing the panel, so only animate real removals.
         queueMicrotask(() => {
            if (node.isConnected || !parent?.isConnected) return;
            snapshot.inert = true;
            snapshot.setAttribute("aria-hidden", "true");
            snapshot.removeAttribute("role");
            snapshot.setAttribute("data-panel-exit", "");
            snapshot.style.animation = "none";
            snapshot.style.pointerEvents = "none";
            for (const element of snapshot.querySelectorAll("[id], [role=dialog]")) {
               element.removeAttribute("id");
               element.removeAttribute("role");
            }
            parent.append(snapshot);
            const easing = getComputedStyle(snapshot).getPropertyValue("--ease").trim() || "ease";
            const animation = snapshot.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 140, easing, fill: "forwards" });
            const card = snapshot.querySelector<HTMLElement>(".dialog");
            if (card) card.style.animation = "none";
            card?.animate([{ transform: "none" }, { transform: "translateY(6px) scale(0.97)" }], { duration: 140, easing, fill: "forwards" });
            void animation.finished.then(
               () => snapshot.remove(),
               () => snapshot.remove()
            );
         });
      };
   }, []);
   const focusable = useCallback(
      () =>
         [...(backdrop.current?.querySelectorAll<HTMLElement>("button,a[href],input,select,textarea,[tabindex]") ?? [])].filter(
            (node) => node.tabIndex >= 0 && !node.matches(":disabled") && node.getClientRects().length && !node.closest("[inert]")
         ),
      []
   );
   useLayoutEffect(() => {
      const previous = document.activeElement;
      (initialFocus ? card.current?.querySelector<HTMLElement>(initialFocus) : undefined)?.focus();
      if (!card.current?.contains(document.activeElement)) focusable()[0]?.focus();
      return () => {
         if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
      };
   }, [focusable, initialFocus]);
   // Removing the focused control drops focus on the page behind, where the dialog's own key handling can't hear it.
   useEffect(() => {
      const recover = (event: KeyboardEvent) => {
         if (event.target !== document.body || [...document.querySelectorAll('[role="dialog"]')].at(-1) !== backdrop.current) return;
         if (event.key === "Escape") close();
         else if (event.key === "Tab") {
            event.preventDefault();
            focusable()[0]?.focus();
         }
      };
      document.addEventListener("keydown", recover);
      return () => document.removeEventListener("keydown", recover);
   }, [close, focusable]);
   const panel = (
      <div ref={card} className={`dialog ${className}`} onClick={(event) => event.stopPropagation()}>
         <h2 id={titleId} className={titleHidden ? "visually-hidden" : undefined}>
            {title}
         </h2>
         {children}
      </div>
   );
   return createPortal(
      <div
         ref={backdrop}
         className="modal-backdrop"
         role="dialog"
         aria-modal="true"
         aria-labelledby={label ? undefined : titleId}
         aria-label={label}
         onPointerDownCapture={(event) => {
            backdropPointer.current = event.target === event.currentTarget;
         }}
         onClick={(event) => {
            if (event.target === event.currentTarget && backdropPointer.current) close();
         }}
         onKeyDown={(event) => {
            if (event.key === "Escape") {
               event.stopPropagation();
               close();
            }
            if (event.key === "Tab") {
               const nodes = focusable();
               const first = nodes[0],
                  last = nodes.at(-1);
               if (event.shiftKey && document.activeElement === first) {
                  event.preventDefault();
                  last?.focus();
               } else if (!event.shiftKey && document.activeElement === last) {
                  event.preventDefault();
                  first?.focus();
               }
            }
         }}
      >
         {below ? (
            <div className="dialog-stack">
               {panel}
               <div className={`dialog ${below.className}`} onClick={(event) => event.stopPropagation()}>
                  {below.content}
               </div>
            </div>
         ) : (
            panel
         )}
         <IconButton label={closeLabel ?? `Close ${title.toLowerCase()}`} className="dialog-close" onClick={close}>
            <X size={18} />
         </IconButton>
      </div>,
      document.fullscreenElement ?? document.body
   );
}
