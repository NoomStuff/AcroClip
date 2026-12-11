import { flushSync } from "react-dom";
import type { NotificationTone } from "./notifications";

// The store changes at once, so the real toast and pills always match its state. Motion runs on a ghost: a fixed, aria-hidden box that resizes between the two shapes with a copy of each inside. Resizing, not scaling, keeps text at its real size.
// Each notification has at most one flight. A new one reverses from where the ghost is, so ghosts never stack.

const SPRING = "cubic-bezier(0.34, 1.36, 0.64, 1)";
// No overshoot: a box that shrinks past its pill and bounces back looks like a glitch.
const SETTLE = "cubic-bezier(0.2, 0.8, 0.2, 1)";
const FLIGHT_MS = 340;
const LEAVE_MS = 160;

const chipSelector = (id: number) => `[data-notification-chip~="${id}"]`;
const toastSelector = (id: number) => `[data-toast-id="${id}"]`;
const pillSelector = (tone: NotificationTone) => `.notification-area > .notification-pill[data-tone="${tone}"]`;

const still = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

// Flights aim at where each pill will land, not where it is mid-glide.
export const pillTargets = new Map<NotificationTone, DOMRect>();

interface Look {
   rect: DOMRect;
   radius: string;
   background: string;
   border: string;
   shadow: string;
}

function look(element: HTMLElement, rect = element.getBoundingClientRect(), radius?: string): Look {
   const style = getComputedStyle(element);
   return {
      rect,
      radius: radius ?? style.borderTopLeftRadius,
      background: style.backgroundColor,
      border: style.borderTopColor,
      shadow: style.boxShadow === "none" ? "0 0 0 0 transparent" : style.boxShadow,
   };
}

const box = (value: Look): Keyframe => ({
   left: `${value.rect.left}px`,
   top: `${value.rect.top}px`,
   width: `${value.rect.width}px`,
   height: `${value.rect.height}px`,
   borderRadius: value.radius,
   backgroundColor: value.background,
   borderColor: value.border,
   boxShadow: value.shadow,
});

function layer(element: HTMLElement, rect: DOMRect): HTMLElement {
   const copy = element.cloneNode(true) as HTMLElement;
   // Keep the copy out of class and attribute lookups meant for the real thing.
   copy.classList.remove("toast", "receiving", "awaiting", "holding");
   copy.removeAttribute("data-notification-chip");
   copy.removeAttribute("data-toast-id");
   copy.removeAttribute("role");
   for (const node of Array.from(copy.querySelectorAll(".holding"))) node.classList.remove("holding");
   for (const node of Array.from(copy.querySelectorAll("[aria-expanded]"))) node.removeAttribute("aria-expanded");
   copy.classList.add("notification-layer");
   copy.style.opacity = "";
   copy.style.width = `${rect.width}px`;
   copy.style.height = `${rect.height}px`;
   return copy;
}

function ghost(...layers: HTMLElement[]): HTMLDivElement {
   const element = document.createElement("div");
   element.className = "notification-ghost";
   element.setAttribute("aria-hidden", "true");
   element.inert = true;
   element.append(...layers);
   document.body.append(element);
   return element;
}

const pillLook = (pill: HTMLElement, rect = pill.getBoundingClientRect()) => look(pill, rect, `${rect.height / 2}px`);

interface Flight {
   ghost: HTMLDivElement;
   pill: HTMLElement;
   toast: HTMLElement;
   release: () => void;
}
const flights = new Map<number, Flight>();

interface Midway {
   look: Look;
   pill: number;
   toast: number;
}

function interrupt(id: number): Midway | null {
   const flight = flights.get(id);
   if (!flight) return null;
   flights.delete(id);
   const midway = {
      look: look(flight.ghost),
      pill: Number(getComputedStyle(flight.pill).opacity),
      toast: Number(getComputedStyle(flight.toast).opacity),
   };
   for (const animation of [...flight.ghost.getAnimations(), ...flight.pill.getAnimations(), ...flight.toast.getAnimations()]) animation.cancel();
   flight.ghost.remove();
   flight.release();
   return midway;
}

function fly(
   id: number,
   route: { from: Look; to: Look; towards: "pill" | "toast" },
   copies: { pill: HTMLElement; toast: HTMLElement },
   midway: Midway | null,
   release: () => void
): void {
   const element = ghost(copies.pill, copies.toast);
   const pillward = route.towards === "pill";
   const [leaving, arriving] = pillward ? [copies.toast, copies.pill] : [copies.pill, copies.toast];
   const fade = { duration: FLIGHT_MS, easing: "linear", fill: "both" as const };
   if (midway) {
      const [out, into] = pillward ? [midway.toast, midway.pill] : [midway.pill, midway.toast];
      leaving.animate([{ opacity: out }, { opacity: 0, offset: 0.4 }, { opacity: 0 }], fade);
      arriving.animate([{ opacity: into }, { opacity: 1, offset: 0.5 }, { opacity: 1 }], fade);
   } else {
      leaving.animate([{ opacity: 1 }, { opacity: 0, offset: 0.4 }, { opacity: 0 }], fade);
      arriving.animate([{ opacity: 0 }, { opacity: 0, offset: 0.2 }, { opacity: 1, offset: 0.6 }, { opacity: 1 }], fade);
   }
   const flight: Flight = { ghost: element, ...copies, release };
   flights.set(id, flight);
   const done = () => {
      if (flights.get(id) !== flight) return;
      flights.delete(id);
      element.remove();
      release();
   };
   element.animate([box(route.from), box(route.to)], { duration: FLIGHT_MS, easing: pillward ? SETTLE : SPRING, fill: "both" }).finished.then(done, done);
}

// commit runs synchronously so the target pill is in place before the flight aims at it.
export function flyToChip(toast: HTMLElement | null, id: number, tone: NotificationTone, commit: () => void): void {
   const midway = interrupt(id);
   if (!toast || still()) return commit();
   const from = midway?.look ?? look(toast);
   const leaving = layer(toast, toast.getBoundingClientRect());
   const existed = !!document.querySelector(pillSelector(tone));
   flushSync(commit);
   const pill = document.querySelector<HTMLElement>(chipSelector(id));
   if (!pill) return;
   const to = pillLook(pill, pillTargets.get(tone) ?? pill.getBoundingClientRect());
   const arriving = layer(pill, to.rect);
   const waiting = existed ? "receiving" : "awaiting";
   pill.classList.add(waiting);
   if (!existed) for (const animation of pill.getAnimations()) animation.cancel();
   fly(id, { from, to, towards: "pill" }, { pill: arriving, toast: leaving }, midway, () => pill.classList.remove(waiting));
}

export function flyFromChip(toast: HTMLElement, id: number): void {
   const midway = interrupt(id);
   const pill = document.querySelector<HTMLElement>(chipSelector(id));
   if (!pill || still()) return;
   const from = midway?.look ?? pillLook(pill);
   const to = look(toast);
   // Opacity, not visibility, so its buttons work while the copy is still growing.
   toast.style.opacity = "0";
   fly(id, { from, to, towards: "toast" }, { pill: layer(pill, pill.getBoundingClientRect()), toast: layer(toast, to.rect) }, midway, () => {
      toast.style.opacity = "";
   });
}

export function closePinned(id: number, tone: NotificationTone, commit: () => void): void {
   flyToChip(document.querySelector<HTMLElement>(toastSelector(id)), id, tone, commit);
}

export function leave(toast: HTMLElement | null, commit: () => void): void {
   const id = Number(toast?.dataset["toastId"]);
   const midway = Number.isFinite(id) ? interrupt(id) : null;
   if (!toast || still()) return commit();
   const rect = midway?.look.rect ?? toast.getBoundingClientRect();
   const copy = layer(toast, toast.getBoundingClientRect());
   flushSync(commit);
   const element = ghost(copy);
   element.classList.add("leaving");
   Object.assign(element.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
   const done = () => element.remove();
   element
      .animate(
         [
            { opacity: 1, transform: "none" },
            { opacity: 0, transform: "translateX(24px) scale(0.96)" },
         ],
         { duration: LEAVE_MS, easing: "ease-in", fill: "both" }
      )
      .finished.then(done, done);
}

export function sweepOut(commit: () => void): void {
   const pills = Array.from(document.querySelectorAll<HTMLElement>(".notification-area > .notification-pill")).reverse();
   if (!pills.length || still()) return commit();
   const animations = pills.map((pill, index) =>
      pill.animate(
         [
            { transform: "none", opacity: 1 },
            { transform: "scale(0.6)", opacity: 0 },
         ],
         {
            duration: 180,
            delay: index * 40,
            easing: "cubic-bezier(0.4, 0, 1, 1)",
            fill: "forwards",
         }
      )
   );
   void Promise.all(animations.map((animation) => animation.finished.catch(() => undefined))).then(commit);
}

export function popIn(element: HTMLElement): void {
   if (still()) return;
   element.animate(
      [
         { transform: "scale(0.6)", opacity: 0 },
         { transform: "none", opacity: 1 },
      ],
      { duration: 300, easing: SPRING }
   );
}

// offsetTop and offsetLeft ignore transforms, so an entrance in progress is not read as a move.
export function glide(container: HTMLElement, last: Map<string, { x: number; y: number }>, key: (element: HTMLElement) => string | undefined): void {
   const next = new Map<string, { x: number; y: number }>();
   for (const child of Array.from(container.children) as HTMLElement[]) {
      const id = key(child);
      if (!id) continue;
      const place = { x: child.offsetLeft, y: child.offsetTop };
      next.set(id, place);
      const before = last.get(id);
      if (!before || still()) continue;
      const dx = before.x - place.x;
      const dy = before.y - place.y;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      child.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration: 360, easing: SPRING, composite: "add" });
   }
   last.clear();
   for (const [id, place] of next) last.set(id, place);
}
