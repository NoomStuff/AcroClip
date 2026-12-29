import { describe, expect, it } from "vitest";
import type { Clip, OverlayView, SavingClip } from "../../../shared/types";
import type { Arrival } from "../saving-clips";
import { deckCards } from "./deck-cards";

const clip = (id: string) => ({ id, path: `C:/clips/${id}.mp4`, thumbnail: `${id}.jpg`, width: 1920, height: 1080 }) as Clip;
const save = (id: string, extended?: string, path?: string): SavingClip => ({
   id,
   requestedAt: 0,
   name: "",
   ...(extended ? { extends: extended } : {}),
   ...(path ? { path } : {}),
});
const landed = (clipId: string, saveId: string): [string, Arrival] => [clipId, { layoutKey: `saving:${saveId}` }];

function deck() {
   const places = new Map<string, string>();
   return (clips: Clip[], saving: SavingClip[] = [], merging: Record<string, string> = {}, arrivals: Array<[string, Arrival]> = []) => {
      const view: OverlayView = {
         open: true,
         capturing: true,
         clips,
         saving,
         merging,
         categories: [],
         shareSizeMB: 10,
         saveShortcut: "Alt+C",
         platform: "win32",
      };
      return deckCards(view, new Map(arrivals), places).map(({ key, id, busy, thumbnail }) => `${key} ${id}${busy ? ` ${busy}` : ""} ${thumbnail}`);
   };
}

describe("deckCards", () => {
   it("adds a card for a new clip, which stays when it lands", () => {
      const cards = deck();
      expect(cards([clip("a")], [save("1")])).toEqual(["saving:1 1 saving ", "a a a.jpg"]);
      expect(cards([clip("b"), clip("a")], [], {}, [landed("b", "1")])).toEqual(["saving:1 b b.jpg", "a a a.jpg"]);
   });

   it("keeps one card from the press until the clip is extended", () => {
      const cards = deck();
      const arrivals = [landed("b", "1")];
      expect(cards([clip("a"), clip("z")], [save("1", "a")])).toEqual(["a 1 extending a.jpg", "z z z.jpg"]);
      expect(cards([clip("b"), clip("a"), clip("z")], [save("1", "a", "C:/clips/b.mp4")], {}, arrivals)).toEqual(["a b extending a.jpg", "z z z.jpg"]);
      expect(cards([clip("b"), clip("a"), clip("z")], [], { a: "b" }, arrivals)).toEqual(["a b extending a.jpg", "z z z.jpg"]);
      expect(cards([clip("b"), clip("z")], [], { a: "b" }, arrivals)).toEqual(["a b extending b.jpg", "z z z.jpg"]);
      expect(cards([clip("b"), clip("z")], [], {}, arrivals)).toEqual(["a b b.jpg", "z z z.jpg"]);
   });

   it("keeps one card when saves pile up", () => {
      const cards = deck();
      const arrivals = [landed("b", "1"), landed("c", "2")];
      expect(cards([clip("a")], [save("1", "a"), save("2", "1")])).toEqual(["a 2 extending a.jpg"]);
      expect(cards([clip("b"), clip("a")], [save("2", "1")], { a: "b" }, arrivals)).toEqual(["a 2 extending a.jpg"]);
      expect(cards([clip("c"), clip("b"), clip("a")], [], { a: "b", b: "c" }, arrivals)).toEqual(["a c extending a.jpg"]);
      expect(cards([clip("c"), clip("b")], [], { b: "c" }, arrivals)).toEqual(["a c extending b.jpg"]);
      expect(cards([clip("c")], [], {}, arrivals)).toEqual(["a c c.jpg"]);
   });

   it("brings the older clip back when they're kept apart", () => {
      const cards = deck();
      const arrivals = [landed("b", "1")];
      cards([clip("b"), clip("a")], [], { a: "b" }, arrivals);
      expect(cards([clip("b"), clip("a")], [], {}, arrivals)).toEqual(["saving:1 b b.jpg", "a a a.jpg"]);
   });
});
