import { dismiss, getSnapshot, minimize, open } from "./notifications";
import { flyAllToChip, flyToChip, throwAway } from "./notification-motion";
import type { Vector } from "./throw";

export const throwOut = (ids: readonly number[], speed?: Vector) => throwAway(ids, () => dismiss(...ids), speed);

/** Brings these up as cards. Whatever was open goes back first, and pressing the same chip again only does that. */
export function toggleOpen(ids: readonly number[]): void {
   const { entries, open: current } = getSnapshot();
   const cards = entries.filter((entry) => current.includes(entry.id));
   if (cards.length === ids.length && cards.every(({ id }) => ids.includes(id))) return flyAllToChip(cards, minimize);
   for (const { id, tone } of cards) if (!ids.includes(id)) flyToChip(id, tone, () => minimize(id));
   open(ids);
}

/** Moves the keyboard to the newest card, else to a chip: the one `id` went to, then any, then Undo. */
export function focusNotifications(id?: number): boolean {
   const find = (selector: string) => document.querySelector<HTMLElement>(selector);
   const target =
      Array.from(document.querySelectorAll<HTMLElement>(".toast")).at(-1) ??
      find(`[data-notification-chip~="${id}"] > .notification-chip-main`) ??
      find(".notification-chip.primary > .notification-chip-main") ??
      find(".chip-undo");
   target?.focus({ preventScroll: true });
   return !!target;
}
