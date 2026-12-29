import type { Clip, OverlayView } from "../../../shared/types";
import { pendingSaves, type Arrival } from "../saving-clips";

export interface DeckCard {
   /** Stays the same while a save turns into a clip, and when a longer clip takes the place of the one it extends. */
   key: string;
   id: string;
   thumbnail: string;
   /** Shows the whole picture, instead of cropping it to the card. */
   whole: boolean;
   /** Only a clip that's done can be used. */
   clip?: Clip;
   busy?: "saving" | "extending";
}

/** Video fills the card like in the library, unless that would crop off more than a sliver. */
const cropped = ({ width, height }: Clip) => !(height > 0) || Math.abs(width / height / (16 / 9) - 1) < 0.12;

const saveKey = (id: string) => `saving:${id}`;

/**
 * The deck, newest first. A clip that's being extended and the save that extends it share one card, so the deck doesn't grow and shrink again.
 * `places` remembers whose place each card took.
 */
export function deckCards(view: OverlayView, arrivals: ReadonlyMap<string, Arrival>, places: Map<string, string>): DeckCard[] {
   const cards: DeckCard[] = [
      ...pendingSaves(view.saving, view.clips, view.platform)
         .toReversed()
         .map((saving) => ({ key: saveKey(saving.id), id: saving.id, thumbnail: saving.thumbnail ?? "", whole: false, busy: "saving" as const })),
      ...view.clips.map((clip) => {
         const arrival = arrivals.get(clip.id);
         return { key: arrival?.layoutKey ?? clip.id, id: clip.id, thumbnail: clip.thumbnail || (arrival?.thumbnail ?? ""), whole: !cropped(clip), clip };
      }),
   ];
   const byKey = new Map(cards.map((card) => [card.key, card]));
   const byId = new Map(cards.map((card) => [card.id, card]));
   const find = (id: string) => byId.get(id) ?? byKey.get(saveKey(id));
   const covered = new Set<string>();
   const extending = new Set<string>();
   const pairs = [...view.saving.flatMap((saving) => (saving.extends ? [[saving.extends, saving.id] as const] : [])), ...Object.entries(view.merging)];
   for (const [olderId, newerId] of pairs) {
      const older = find(olderId);
      const newer = find(newerId);
      if (!newer || older === newer) continue;
      extending.add(newer.key);
      if (!older) continue;
      covered.add(older.key);
      places.set(newer.key, older.key);
   }
   return cards
      .filter((card) => !covered.has(card.key))
      .map((card) => {
         let { key } = card;
         let first = card;
         for (let older = places.get(key); older !== undefined; older = places.get(key)) {
            const beside = byKey.get(older);
            // They were kept apart after all.
            if (beside && !covered.has(older)) {
               places.delete(key);
               break;
            }
            first = beside ?? first;
            key = older;
         }
         if (!extending.has(card.key)) return { ...card, key };
         return { key, id: card.id, thumbnail: first.thumbnail || card.thumbnail, whole: first.whole, busy: "extending" };
      });
}
