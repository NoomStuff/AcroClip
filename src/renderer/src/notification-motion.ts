import { flushSync } from "react-dom";
import type { NotificationTone } from "./notifications";
import { flingFrames, flingTiming, takePose, type Vector } from "./throw";

// The store changes at once, so the real toast and chips always match its state. Motion runs on a ghost: a fixed, aria-hidden box that resizes between the two shapes with a copy of each inside. Resizing, not scaling, keeps text at its real size.
// Each notification has at most one flight. A new one reverses from where the ghost is, so ghosts never stack.

const SPRING = "cubic-bezier(0.34, 1.36, 0.64, 1)";
// No overshoot: a box that shrinks past its chip and bounces back looks like a glitch.
const SETTLE = "cubic-bezier(0.2, 0.8, 0.2, 1)";
const FLIGHT_MS = 340;
const GLIDE = "cubic-bezier(0.22, 0.8, 0.3, 1)";
const GLIDE_MS = 300;
const LEAVE_MS = 200;
const STAGGER_MS = 45;
/** What a card is thrown with when nobody's hand did it. */
const NUDGE: Vector = { x: -0.8, y: -0.35 };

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
   Object.assign(copy.style, { opacity: "", translate: "", rotate: "", visibility: "" });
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
   release: () => void,
   { speed, delay = 0 }: { speed?: Vector | undefined; delay?: number } = {}
): void {
   const element = ghost(copies.chip, copies.toast);
   const chipward = route.towards === "chip";
   const [leaving, arriving] = chipward ? [copies.toast, copies.chip] : [copies.chip, copies.toast];
   const fade = { duration: FLIGHT_MS, delay, easing: "linear", fill: "both" as const };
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
   if (speed) carry(element, speed);
   element
      .animate([box(route.from), box(route.to)], { duration: FLIGHT_MS, delay, easing: chipward ? SETTLE : SPRING, fill: "both" })
      .finished.then(done, done);
}

/** Lets a flight start at the speed of the hand and bend into its route. */
function carry(element: HTMLElement, speed: Vector): void {
   const fade = 55;
   const frames = Array.from({ length: 21 }, (_, step) => {
      const time = (step / 20) * FLIGHT_MS;
      const reach = time * Math.exp(-time / fade) * (1 - step / 20);
      return { translate: `${speed.x * reach}px ${speed.y * reach}px` };
   });
   element.animate(frames, { duration: FLIGHT_MS });
}

/** Cards that already left in a way of their own. */
const departed = new WeakSet<HTMLElement>();

export interface Card {
   id: number;
   tone: NotificationTone;
}

/** False for a card scrolled out of the stack, which leaves and arrives unseen. */
function inView(card: HTMLElement): boolean {
   const stack = card.closest(".toast-stack")!.getBoundingClientRect();
   const { top, bottom } = card.getBoundingClientRect();
   return bottom > stack.top && top < stack.bottom;
}

/** Puts cards away in their chips, the first one first. `commit` runs synchronously so the chips are in place before the flights aim at them. */
export function flyToChip(cards: readonly Card[], commit: () => void, speed?: Vector): void {
   const leaving = cards.flatMap(({ id, tone }) => {
      const toast = document.querySelector<HTMLElement>(toastSelector(id));
      const midway = interrupt(id);
      if (!toast || still()) return [];
      if (!inView(toast)) {
         departed.add(toast);
         return [];
      }
      toast.style.rotate = "";
      return [{ id, tone, toast, midway, from: midway?.look ?? look(toast), copy: layer(toast), existed: !!document.querySelector(toneChipSelector(tone)) }];
   });
   flushSync(commit);
   leaving.forEach(({ id, tone, toast, midway, from, copy, existed }, index) => {
      const chip = document.querySelector<HTMLElement>(chipSelector(id));
      if (!chip) return;
      departed.add(toast);
      const to = chipLook(chip, chipTargets.get(tone) ?? chip.getBoundingClientRect());
      const arriving = layer(chip);
      const waiting = existed ? "receiving" : "awaiting";
      chip.classList.add(waiting);
      if (!existed) for (const animation of chip.getAnimations()) animation.cancel();
      const release = () => chip.classList.remove(waiting);
      fly(id, { from, to, towards: "chip" }, { chip: arriving, toast: copy }, midway, release, { speed, delay: index * STAGGER_MS });
   });
}

/** Grows a card out of its own chip, or out of the job chip it's about. */
export function flyFromChip(toast: HTMLElement, id: number, source: string | null): void {
   const midway = interrupt(id);
   const own = document.querySelector<HTMLElement>(chipSelector(id));
   const chip = own ?? (source ? document.querySelector<HTMLElement>(`.job-chip[data-source="${CSS.escape(source)}"]`) : null);
   if (!chip || still() || !inView(toast)) return;
   const from = midway?.look ?? chipLook(chip);
   const copy = layer(chip);
   // The job is over and its chip became this card, so it isn't also seen leaving.
   if (!own && (chip.dataset["exiting"] !== undefined || !chip.classList.contains("result"))) chip.style.visibility = "hidden";
   toast.style.animation = "none";
   const to = look(toast);
   // Opacity, not visibility, so its buttons work while the copy is still growing.
   toast.style.opacity = "0";
   fly(id, { from, to, towards: "toast" }, { chip: copy, toast: layer(toast) }, midway, () => {
      toast.style.opacity = "";
   });
}

/** A copy of a card or chip where it is now, for when it's about to leave the page. */
function stand(element: HTMLElement, midway: Midway | null = null): HTMLDivElement {
   const now = midway?.look ?? look(element);
   const copy = ghost(layer(element));
   copy.classList.add("leaving");
   Object.assign(copy.style, box(now));
   return copy;
}

/** Throws cards off to the left. Several leave one after the other. */
export function throwAway(ids: readonly number[], commit: () => void, speed: Vector = NUDGE): void {
   if (still()) return flushSync(commit);
   const thrown = ids.flatMap((id) => {
      const toast = document.querySelector<HTMLElement>(toastSelector(id));
      if (!toast) return [];
      const midway = interrupt(id);
      departed.add(toast);
      if (!inView(toast)) return [];
      const from = takePose(toast);
      const element = stand(toast, midway);
      return [{ element, from }];
   });
   flushSync(commit);
   thrown.forEach(({ element, from }, index) => {
      const done = () => element.remove();
      element.animate(flingFrames(from, speed), { ...flingTiming, delay: index * STAGGER_MS }).finished.then(done, done);
   });
}

/** Fades a card or chip that left by itself, like a problem that got solved. Call it while it's still on the page. */
export function fadeOut(element: HTMLElement): void {
   if (still() || departed.has(element)) return;
   const now = stand(element);
   now.remove();
   queueMicrotask(() => {
      if (element.isConnected || departed.has(element)) return;
      interrupt(Number(element.dataset["toastId"]));
      document.body.append(now);
      const done = () => now.remove();
      now.animate([{ opacity: 1 }, { opacity: 0, scale: "0.9" }], { duration: LEAVE_MS, easing: "ease-in", fill: "both" }).finished.then(done, done);
   });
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

/**
 * Slides children from where they last sat. Places count from the container's bottom right corner, which is the one that stays put.
 * Offsets ignore transforms, so an entrance in progress is not read as a move. `scrolled` is how far the change itself scrolled them.
 */
export function glide(container: HTMLElement, last: Map<string, Vector>, key: (element: HTMLElement) => string | undefined, scrolled = 0): void {
   const next = new Map<string, Vector>();
   for (const child of Array.from(container.children) as HTMLElement[]) {
      const id = key(child);
      if (!id) continue;
      const place = { x: child.offsetLeft + child.offsetWidth - container.offsetWidth, y: child.offsetTop + child.offsetHeight - container.offsetHeight };
      next.set(id, place);
      const before = last.get(id);
      if (!before || still()) continue;
      const dx = before.x - place.x;
      const dy = before.y - place.y + scrolled;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      child.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration: GLIDE_MS, easing: GLIDE, composite: "add" });
   }
   last.clear();
   for (const [id, place] of next) last.set(id, place);
}
