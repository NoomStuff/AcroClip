import { useCallback, useRef, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

// Cards are thrown the way osu!lazer throws its notifications: they give a little under the hand, tilt when pulled left, and keep the speed they were let go with.

export interface Vector {
   x: number;
   y: number;
}
interface Pose extends Vector {
   /** Degrees. */
   tilt: number;
}
export type Aim = "left" | "right";

/** How far the hand moves before letting go is enough. Left takes the card away, so it is further. */
const REACH = { left: 140, right: 56 };
const START_PX = 4;
/** Pixels a millisecond. */
const FLICK_SPEED = 0.35;
const MAX_SPEED = 4;
const TRAIL_MS = 60;
const REST_MS = 50;
const GIVE = 0.9;
const TILT = 0.08;
const GRAVITY = 0.0035;
const FLING_MS = 520;
const FRAME_MS = 1000 / 60;

const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const limit = (value: number, most: number) => Math.max(-most, Math.min(most, value));

const scaled = ({ x, y }: Vector, length: (distance: number) => number): Vector => {
   const distance = Math.hypot(x, y);
   const scale = distance ? length(distance) / distance : 0;
   return { x: x * scale, y: y * scale };
};
/** Where a card sits for a hand that moved this far, and back. */
const give = (hand: Vector) => scaled(hand, (distance) => distance ** GIVE);
const handAt = (card: Vector) => scaled(card, (distance) => distance ** (1 / GIVE));

/** What letting go does: a flick decides by its direction, a slow drag by how far it went. */
export function release(hand: Vector, speed: Vector): Aim | null {
   if (Math.abs(speed.x) >= FLICK_SPEED && Math.abs(speed.x) > Math.abs(speed.y) * 0.75) {
      const aim = speed.x < 0 ? "left" : "right";
      return hand.x < 0 === speed.x < 0 ? aim : null;
   }
   return aimOf(hand);
}
const aimOf = ({ x }: Vector): Aim | null => (x <= -REACH.left ? "left" : x >= REACH.right ? "right" : null);

const frame = ({ x, y, tilt }: Pose): Keyframe => ({ translate: `${x.toFixed(2)}px ${y.toFixed(2)}px`, rotate: `${tilt.toFixed(3)}deg` });

/** A spring that starts at the hand's speed, so the card never stops dead before it returns. */
export function settleFrames(from: Pose, speed: Vector): Keyframe[] {
   const pull = 0.019;
   const drag = pull * 0.5;
   const swing = Math.sqrt(pull ** 2 - drag ** 2);
   const at = (start: number, velocity: number, time: number) =>
      Math.exp(-drag * time) * (start * Math.cos(swing * time) + ((velocity + drag * start) / swing) * Math.sin(swing * time));
   const reach = Math.hypot(from.x, from.y) + Math.hypot(speed.x, speed.y) / swing + 1;
   const duration = Math.log(reach / 0.25) / drag;
   const frames: Keyframe[] = [];
   for (let time = 0; time < duration; time += FRAME_MS)
      frames.push(frame({ x: at(from.x, speed.x, time), y: at(from.y, speed.y, time), tilt: at(from.tilt, speed.x * TILT, time) }));
   return [...frames, frame({ x: 0, y: 0, tilt: 0 })];
}

/** Off to the left at the hand's speed, falling and turning as it goes. */
export function flingFrames(from: Pose, speed: Vector): Keyframe[] {
   const x = Math.min(speed.x, -0.6);
   const steps = Math.round(FLING_MS / FRAME_MS);
   return Array.from({ length: steps + 1 }, (_, step) => {
      const time = (step / steps) * FLING_MS;
      return {
         ...frame({ x: from.x + x * time, y: from.y + speed.y * time + (GRAVITY * time ** 2) / 2, tilt: from.tilt + x * 0.03 * time }),
         opacity: 1 - (step / steps) ** 2,
      };
   });
}
export const flingTiming = { duration: FLING_MS, easing: "linear", fill: "both" } as const;

function pose(element: HTMLElement): Pose {
   const { translate, rotate } = getComputedStyle(element);
   const [x = 0, y = 0] = translate === "none" ? [] : translate.split(" ").map(parseFloat);
   return { x, y, tilt: rotate === "none" ? 0 : parseFloat(rotate) };
}
const put = (element: HTMLElement, value: Pose) => Object.assign(element.style, frame(value));

const settling = new WeakMap<HTMLElement, Animation>();

/** Puts a card back in its place at once, and says where it was. */
export function takePose(element: HTMLElement): Pose {
   const value = pose(element);
   settling.get(element)?.cancel();
   settling.delete(element);
   element.style.translate = element.style.rotate = "";
   return value;
}

function settle(element: HTMLElement, speed: Vector) {
   const from = takePose(element);
   if (still()) return;
   const frames = settleFrames(from, speed);
   const animation = element.animate(frames, { duration: (frames.length - 1) * FRAME_MS });
   settling.set(element, animation);
   animation.onfinish = () => settling.delete(element);
}

interface ThrowHandlers {
   onThrow: (aim: Aim, speed: Vector) => void;
   onTap: () => void;
   onAim: (aim: Aim | null) => void;
   onHold: (held: boolean) => void;
}

export function useThrow(card: RefObject<HTMLElement | null>, handlers: ThrowHandlers) {
   const latest = useRef(handlers);
   latest.current = handlers;
   return useCallback(
      (down: ReactPointerEvent<HTMLElement>) => {
         const element = card.current;
         if (!element || down.button !== 0 || !down.isPrimary || (down.target instanceof Element && down.target.closest("button, a"))) return;
         // A card caught on its way back carries on from where it is.
         const caught = settling.has(element);
         const from = caught ? takePose(element) : { x: 0, y: 0, tilt: 0 };
         if (caught) put(element, from);
         const reached = handAt(from);
         let origin = { x: down.clientX - reached.x, y: down.clientY - reached.y };
         let hand: Vector = reached;
         let dragging = caught;
         let aim: Aim | null = null;
         let trail = [{ x: down.clientX, y: down.clientY, at: down.timeStamp }];
         element.setPointerCapture(down.pointerId);
         const hold = () => {
            element.dataset["held"] = "";
            latest.current.onHold(true);
         };
         if (dragging) hold();

         const move = (event: PointerEvent) => {
            if (event.pointerId !== down.pointerId) return;
            if (!dragging) {
               if (Math.hypot(event.clientX - origin.x, event.clientY - origin.y) < START_PX) return;
               // Counted from here, so the card doesn't jump by what it took to notice the drag.
               origin = { x: event.clientX, y: event.clientY };
               dragging = true;
               hold();
            }
            trail = [...trail.filter((point) => event.timeStamp - point.at <= TRAIL_MS), { x: event.clientX, y: event.clientY, at: event.timeStamp }];
            hand = { x: event.clientX - origin.x, y: event.clientY - origin.y };
            const place = give(hand);
            put(element, { ...place, tilt: Math.min(0, place.x * TILT) });
            const next = aimOf(hand);
            if (next !== aim) latest.current.onAim((aim = next));
         };
         const speedAt = (time: number): Vector => {
            const first = trail[0]!;
            const last = trail.at(-1)!;
            const passed = last.at - first.at;
            if (passed <= 0 || time - last.at > REST_MS) return { x: 0, y: 0 };
            return { x: limit((last.x - first.x) / passed, MAX_SPEED), y: limit((last.y - first.y) / passed, MAX_SPEED) };
         };
         const end = (event: PointerEvent) => {
            if (event.pointerId !== down.pointerId) return;
            for (const type of ends) element.removeEventListener(type, end);
            element.removeEventListener("pointermove", move);
            delete element.dataset["held"];
            const { onThrow, onTap, onAim, onHold } = latest.current;
            const released = event.type === "pointerup";
            if (!dragging) {
               if (released) onTap();
               return;
            }
            const speed = released ? speedAt(event.timeStamp) : { x: 0, y: 0 };
            const thrown = released ? release(hand, speed) : null;
            if (thrown) return onThrow(thrown, speed);
            onAim(null);
            onHold(false);
            settle(element, speed);
         };
         const ends = ["pointerup", "pointercancel", "lostpointercapture"] as const;
         for (const type of ends) element.addEventListener(type, end);
         element.addEventListener("pointermove", move);
      },
      [card]
   );
}
