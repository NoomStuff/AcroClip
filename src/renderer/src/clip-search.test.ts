import { expect, it } from "vitest";
import type { Clip } from "../../shared/types";
import { applySuggestion, parseSearch, SearchIndex, searchText, suggest } from "./clip-search";

const clip = (id: string, values: Partial<Clip>) =>
   ({
      id,
      name: id,
      source: "Valorant",
      relativePath: `${id}.mp4`,
      createdAt: 0,
      categories: [],
      shareables: [],
      tracks: [{}],
      width: 16,
      height: 9,
      duration: 10,
      size: 5e6,
      ...values,
   }) as Clip;
const clips = [
   clip("Overtime shot", {
      source: "Rocket League",
      relativePath: "Rocket League/Ranked/Overtime shot.mp4",
      createdAt: new Date(2026, 11, 20, 21).getTime(),
      categories: ["clutch", "friends"],
      duration: 24,
      size: 30e6,
      shared: true,
      width: 9,
      height: 16,
   }),
   clip("Café ace", { createdAt: new Date(2026, 10, 3, 12).getTime(), categories: ["clutch"], watched: true, duration: 75 }),
   clip("Night walk", { source: "Elden Ring", notes: "Beat Malenia\non the 40th try", createdAt: new Date(2025, 11, 31, 23).getTime() }),
];
const tags = [
   { id: "clutch", name: "Clutch" },
   { id: "friends", name: "With friends" },
];
const index = new SearchIndex(clips, searchText(tags, "en-GB"), new Date(2026, 11, 21, 12));
const found = (query: string) =>
   clips
      .filter(parseSearch(query, index).matches)
      .map(({ id }) => id[0])
      .join("");

it.each([
   ["shot overtime", "O"],
   ['"overtime shot"', "O"],
   ['"shot overtime"', ""],
   ["cafe", "C"],
   ["malenia", "N"],
   ["clutch december", "O"],
   ["-clutch", "N"],
   ["tag:clutch -tag:friends", "C"],
   ['tag:"with friends"', "O"],
   ["app:valorant,elden", "CN"],
   ["game:rocket", "O"],
   ['folder:"rocket league"', "O"],
   ["date:yesterday", "O"],
   ["date:sunday", "O"],
   ["date:november", "C"],
   ["date:2025", "N"],
   ["after:2026-11", "OC"],
   ["before:2026-11-03", "N"],
   ["after:7d", "O"],
   ["is:new", "ON"],
   ["is:untagged", "N"],
   ["is:shared", "O"],
   ["is:shareable", ""],
   ["is:vertical,watched", "OC"],
   ["-is:tagged", "N"],
   ["is:silent", ""],
   [">20s", "OC"],
   ["duration:10s..30s", "ON"],
   ["duration:1:15", "C"],
   ["size:<20mb >1m", "C"],
   ["overtime - shot", "O"],
   ["tag:", "OCN"],
])("%s finds %s", (query, expected) => expect(found(query)).toBe(expected));

it("leaves an unreadable filter out of the search and reports it", () => {
   for (const query of ["date:banana", "after:2026-13", "size:big", "date:2026-02-30"]) {
      const search = parseSearch(query, index);
      expect([search.active, search.terms[0]?.unreadable], query).toEqual([false, true]);
   }
   expect(parseSearch("note:this", index).terms[0]).toMatchObject({ key: null, unreadable: false });
});

it("suggests values that would find something and completes them in place", () => {
   const pick = (query: string, caret = query.length) => {
      const list = suggest(query, caret, index);
      return list.items[0] && applySuggestion(query, list, list.items[0]);
   };
   expect(pick("clu")).toEqual({ query: "tag:Clutch ", caret: 11 });
   expect(pick("-fri")?.query).toBe('-tag:"With friends" ');
   expect(pick("tag:clutch,wi")?.query).toBe('tag:clutch,"With friends" ');
   expect(pick("app: overtime", 4)?.query).toBe('app:"Rocket League" overtime');
   expect(pick("du")?.query).toBe("duration:");
   expect(suggest("app:elden tag:", 14, index).items).toEqual([]);
   expect(suggest("is:", 3, index).items.map(({ value }) => value)).toEqual(["new", "watched", "tagged", "untagged", "shared", "vertical"]);
   expect(suggest("app:elden ", 10, index).items.map(({ key }) => key)).not.toContain("tag");
});
