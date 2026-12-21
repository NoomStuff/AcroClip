import { flushSync } from "react-dom";
import type { NotificationTone } from "./notifications";

// The store changes at once, so the real toast and chips always match its state. Motion runs on a ghost: a fixed, aria-hidden box that resizes between the two shapes with a copy of each inside. Resizing, not scaling, keeps text at its real size.
// Each notification has at most one flight. A new one reverses from where the ghost is, so ghosts never stack.

const SPRING = "cubic-bezier(0.34, 1.36, 0.64, 1)";
// No overshoot: a box that shrinks past its chip and bounces back looks like a glitch.
const SETTLE = "cubic-bezier(0.2, 0.8, 0.2, 1)";
const FLIGHT_MS = 340;
const LEAVE_MS = 160;

const chipSelector = (id: number) => `[data-notification-chip~="${id}"]`;
const toastSelector = (id: number) => `[data-toast-id="${id}"]`;
const toneChipSelector = (tone: NotificationTone) => `.notification-area > .notification-chip[data-tone="${tone}"]`;

const still = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

// Flights aim at where each chip will land, not where it is mid-glide.
export const chipTargets = new Map<NotificationTone, DOMRect>();

interface Look {
   rect: DOMRect;
   radius: string;
   shape: string;
   background: string;
   border: string;
   shadow: string;
}

function look(element: HTMLElement, rect = element.getBoundingClientRect(), radius?: string): Look {
   const style = getComputedStyle(element);
   return {
      rect,
      radius: radius ?? style.borderTopLeftRadius,
      shape: style.getPropertyValue("corner-top-left-shape"),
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
   cornerShape: value.shape,
   backgroundColor: value.background,
   borderColor: value.border,
   boxShadow: value.shadow,
});

function layer(element: HTMLElement): HTMLElement {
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
   // Text styles inherited from the status bar are lost once the copy moves to the body.
   const { font, width, height } = getComputedStyle(element);
   Object.assign(copy.style, { font, width, height });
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

const chipLook = (chip: HTMLElement, rect = chip.getBoundingClientRect()) => look(chip, rect, `${rect.height / 2}px`);

interface Flight {
   ghost: HTMLDivElement;
   chip: HTMLElement;
   toast: HTMLElement;
   release: () => void;
}
const flights = new Map<number, Flight>();

interface Midway {
   look: Look;
   chip: number;
   toast: number;
}

function interrupt(id: number): Midway | null {
   const flight = flights.get(id);
   if (!flight) return null;
   flights.delete(id);
   const midway = {
      look: look(flight.ghost),
      chip: Number(getComputedStyle(flight.chip).opacity),
      toast: Number(getComputedStyle(flight.toast).opacity),
   };
   for (const animation of [...flight.ghost.getAnimations(), ...flight.chip.getAnimations(), ...flight.toast.getAnimations()]) animation.cancel();
   flight.ghost.remove();
   flight.release();
   return midway;
}

function fly(
   id: number,
   route: { from: Look; to: Look; towards: "chip" | "toast" },
   copies: { chip: HTMLElement; toast: HTMLElement },
   midway: Midway | null,
   release: () => void
): void {
   const element = ghost(copies.chip, copies.toast);
   const chipward = route.towards === "chip";
   const [leaving, arriving] = chipward ? [copies.toast, copies.chip] : [copies.chip, copies.toast];
   const fade = { duration: FLIGHT_MS, easing: "linear", fill: "both" as const };
   if (midway) {
      const [out, into] = chipward ? [midway.toast, midway.chip] : [midway.chip, midway.toast];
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
   element.animate([box(route.from), box(route.to)], { duration: FLIGHT_MS, easing: chipward ? SETTLE : SPRING, fill: "both" }).finished.then(done, done);
}

// commit runs synchronously so the target chip is in place before the flight aims at it.
export function flyToChip(toast: HTMLElement | null, id: number, tone: NotificationTone, commit: () => void): void {
   const midway = interrupt(id);
   if (!toast || still()) return commit();
   const from = midway?.look ?? look(toast);
   const leaving = layer(toast);
   const existed = !!document.querySelector(toneChipSelector(tone));
   flushSync(commit);
   const chip = document.querySelector<HTMLElement>(chipSelector(id));
   if (!chip) return;
   const to = chipLook(chip, chipTargets.get(tone) ?? chip.getBoundingClientRect());
   const arriving = layer(chip);
   const waiting = existed ? "receiving" : "awaiting";
   chip.classList.add(waiting);
   if (!existed) for (const animation of chip.getAnimations()) animation.cancel();
   fly(id, { from, to, towards: "chip" }, { chip: arriving, toast: leaving }, midway, () => chip.classList.remove(waiting));
}

export function flyFromChip(toast: HTMLElement, id: number): void {
   const midway = interrupt(id);
   const chip = document.querySelector<HTMLElement>(chipSelector(id));
   if (!chip || still()) return;
   const from = midway?.look ?? chipLook(chip);
   const to = look(toast);
   // Opacity, not visibility, so its buttons work while the copy is still growing.
   toast.style.opacity = "0";
   fly(id, { from, to, towards: "toast" }, { chip: layer(chip), toast: layer(toast) }, midway, () => {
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
   const copy = layer(toast);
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
   const chips = Array.from(document.querySelectorAll<HTMLElement>(".notification-area > .notification-chip")).reverse();
   if (!chips.length || still()) return commit();
   const animations = chips.map((chip, index) =>
      chip.animate(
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
