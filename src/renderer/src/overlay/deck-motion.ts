import type { FrameScheduler } from "../slider-motion";

/** The front card gets to a new spot in about a sixth of a second and overshoots a little. Each one behind it follows later, which gives the deck depth. */
const stiffness = (depth: number) => 420 / (1 + Math.max(0, depth) * 0.45);
const settling = 0.7;
const longestStep = 1 / 240;
/** How far the deck gives past its first and last clip, in clips. */
const slack = 0.5;
const nudge = 7;
const topSpeed = 14;

/** A card's place by depth: 0 is in front, 1 the older clip behind it and -1 the newer one that left. */
interface Place {
   at: number;
   speed: number;
   target: number;
}

export interface DeckLayout {
   depths: ReadonlyMap<string, number>;
   /** How many clips are newer and older than the one in front. */
   newer: number;
   older: number;
}

/**
 * Springs the cards to their places. They keep their speed when the place changes on the way, so quick steps add up to one movement.
 * `turn` asks for the older clip with 1 and the newer one with -1 once a swipe carries the deck that far.
 */
export function createDeckMotion(
   paint: (key: string, depth: number) => void,
   turn: (by: 1 | -1) => void,
   scheduler: FrameScheduler,
   still: () => boolean = () => false
) {
   const places = new Map<string, Place>();
   let room = { newer: 0, older: 0 };
   let frame = 0;
   let lastTime: number | null = null;
   let pulledAt: number | null = null;
   let turning = false;
   let unseen = 0;

   /** Where the front card is: below 0 on the way to the older clip, above 0 on the way to the newer one. */
   const lead = () => {
      for (const place of places.values()) if (place.target === 0) return place.at;
      return 0;
   };
   /** Less the further the deck is past its end, and all of it on the way back. */
   const give = (by: number) => {
      const past = by > 0 ? -lead() - room.older : lead() - room.newer;
      return past <= 0 ? 1 : Math.max(0, 1 - past / slack) ** 2;
   };
   const paintAll = () => places.forEach((place, key) => paint(key, place.at));
   const step = (time: number) => {
      frame = 0;
      const delta = Math.min(Math.max(lastTime === null ? 1 / 120 : (time - lastTime) / 1000, 0), 0.06);
      lastTime = time;
      const steps = Math.ceil(delta / longestStep);
      let moving = false;
      for (const place of places.values()) {
         const pull = stiffness(place.target);
         const damping = 2 * settling * Math.sqrt(pull);
         for (let index = 0; index < steps; index++) {
            place.speed += ((place.target - place.at) * pull - place.speed * damping) * (delta / steps);
            place.at += place.speed * (delta / steps);
         }
         if (Math.abs(place.target - place.at) < 0.0005 && Math.abs(place.speed) < 0.01) {
            place.at = place.target;
            place.speed = 0;
         } else moving = true;
      }
      paintAll();
      if (moving) frame = scheduler.request(step);
      else lastTime = null;
   };
   const run = () => {
      if (frame || pulledAt !== null) return;
      lastTime = null;
      frame = scheduler.request(step);
   };
   const turnTo = (by: 1 | -1) => {
      if (turning || (by > 0 ? room.older : room.newer) < 1) return;
      turning = true;
      turn(by);
   };
   const push = (speed: number) => {
      for (const place of places.values()) place.speed = Math.max(-topSpeed, Math.min(topSpeed, place.speed + speed));
   };

   return {
      place({ depths, newer, older }: DeckLayout) {
         // A jump too far for any card to stay still comes from the right side.
         const jump = places.size ? Math.sign(newer - room.newer) : 0;
         room = { newer, older };
         turning = false;
         for (const key of [...places.keys()]) if (!depths.has(key)) places.delete(key);
         const known = [...places];
         for (const [key, target] of depths) {
            const place = places.get(key);
            if (place) place.target = target;
         }
         for (const [key, target] of depths) {
            if (places.has(key)) continue;
            // A new card moves along with its neighbour, so one that lands in front pushes the others back.
            const beside = known.reduce<Place | null>(
               (best, [, place]) => (!best || Math.abs(place.target - target - 0.1) < Math.abs(best.target - target - 0.1) ? place : best),
               null
            );
            places.set(key, { target, at: target + (beside ? beside.at - beside.target : jump), speed: beside?.speed ?? 0 });
         }
         if (still())
            for (const place of places.values()) {
               place.at = place.target;
               place.speed = 0;
            }
         paintAll();
         if ([...places.values()].some((place) => place.at !== place.target)) run();
      },
      /** Bumps into the end of the deck, on the older side with 1 and the newer one with -1. */
      bump(by: 1 | -1) {
         if (still()) return;
         push(-by * nudge * give(by));
         run();
      },
      /** Moves the deck along with a swipe, by a share of a clip. */
      pull(by: number, time: number) {
         if (still()) {
            unseen += by;
            if (turning || Math.abs(unseen) < 0.5) return;
            turnTo(unseen > 0 ? 1 : -1);
            unseen = 0;
            return;
         }
         scheduler.cancel(frame);
         frame = 0;
         const moved = -by * give(by);
         const elapsed = pulledAt === null ? 1 / 60 : Math.max((time - pulledAt) / 1000, 1 / 240);
         pulledAt = time;
         for (const place of places.values()) {
            place.at += moved;
            place.speed += (Math.max(-topSpeed, Math.min(topSpeed, moved / elapsed)) - place.speed) * 0.5;
         }
         paintAll();
         const ahead = -lead();
         if (Math.abs(ahead) > 0.5) turnTo(ahead > 0 ? 1 : -1);
      },
      /** Lets go of a swipe. A quick one carries on to the next clip. */
      release() {
         unseen = 0;
         if (pulledAt === null) return;
         pulledAt = null;
         const front = [...places.values()].find((place) => place.target === 0);
         const landing = front ? -(front.at + front.speed * 0.15) : 0;
         if (Math.abs(landing) > 0.5) turnTo(landing > 0 ? 1 : -1);
         run();
      },
      dispose() {
         scheduler.cancel(frame);
         frame = 0;
      },
   };
}
