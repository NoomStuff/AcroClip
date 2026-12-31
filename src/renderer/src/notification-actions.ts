import { dismiss, getSnapshot, minimize, open } from "./notifications";
import { flyToChip, throwAway, type Card } from "./notification-motion";
import type { Vector } from "./throw";

export const throwOut = (ids: readonly number[], speed?: Vector) => throwAway(ids, () => dismiss(...ids), speed);

export const putAway = (cards: readonly Card[], speed?: Vector) => flyToChip(cards, () => minimize(...cards.map(({ id }) => id)), speed);

/** Brings these up as cards. Whatever was open goes back first, and pressing the same chip again only does that. */
export function toggleOpen(ids: readonly number[]): void {
   const { entries, open: current } = getSnapshot();
   const cards = entries.filter((entry) => current.includes(entry.id));
   const same = cards.length === ids.length && cards.every(({ id }) => ids.includes(id));
   putAway(same ? cards : cards.filter(({ id }) => !ids.includes(id)));
   if (!same) open(ids);
}

/** Moves the keyboard to the newest card, else to a chip: the one `id` went to, then any. */
export function focusNotifications(id?: number): boolean {
   const find = (selector: string) => document.querySelector<HTMLElement>(selector);
   const target =
      Array.from(document.querySelectorAll<HTMLElement>(".toast")).at(-1) ??
      find(`[data-notification-chip~="${id}"] > .notification-chip-main`) ??
      find(".notification-chip.primary > .notification-chip-main");
   target?.focus({ preventScroll: true });
   return !!target;
}
