import { useLayoutEffect, useRef, useState } from "react";
import { createDeckMotion, type DeckLayout } from "./deck-motion";

/** Cards that show from behind the front one. */
export const peeking = 2;

const clamp = (value: number) => Math.max(0, Math.min(1, value));

function paintCard(card: HTMLElement, depth: number): void {
   // The clip that leaves is a solid card sliding off the stack. It speeds up on the way, and only fades once it's clear of the next one.
   const off = Math.max(0, -depth);
   // Like a row of cards going away from the eye: smaller and closer together the further back.
   const scale = 1 / (1 + Math.max(depth, -0.4) * 0.2);
   const x = depth * scale * -19.6 + off * off * 40;
   const opacity = Math.min(clamp((0.95 - off) / 0.35), clamp(peeking + 1 - depth));
   card.style.transform = `translateX(${x.toFixed(3)}%) scale(${scale.toFixed(5)})`;
   card.style.opacity = opacity.toFixed(3);
   card.style.visibility = opacity ? "" : "hidden";
   card.style.setProperty("--shade", (clamp(depth) * 0.45 + Math.max(0, depth - 1) * 0.2).toFixed(3));
}

/** Moves the cards of the deck. `ref` ties a card to its key. */
export function useDeckMotion(layout: DeckLayout, turn: (by: 1 | -1) => void) {
   const cards = useRef(new Map<string, HTMLElement>());
   const latestTurn = useRef(turn);
   latestTurn.current = turn;
   const [motion] = useState(() =>
      createDeckMotion(
         (key, depth) => {
            const card = cards.current.get(key);
            if (card) paintCard(card, depth);
         },
         (by) => latestTurn.current(by),
         { request: (callback) => requestAnimationFrame(callback), cancel: (frame) => cancelAnimationFrame(frame) },
         () => matchMedia("(prefers-reduced-motion: reduce)").matches
      )
   );
   const [refs] = useState(() => new Map<string, (card: HTMLElement | null) => void>());
   const order = [layout.newer, layout.older, ...layout.depths].flat().join("\n");
   const latestLayout = useRef(layout);
   latestLayout.current = layout;
   useLayoutEffect(() => motion.place(latestLayout.current), [motion, order]);
   useLayoutEffect(() => () => motion.dispose(), [motion]);
   return {
      motion,
      ref: (key: string) => {
         const known = refs.get(key);
         if (known) return known;
         const ref = (card: HTMLElement | null) => {
            if (card) cards.current.set(key, card);
            else {
               cards.current.delete(key);
               refs.delete(key);
            }
         };
         refs.set(key, ref);
         return ref;
      },
   };
}
