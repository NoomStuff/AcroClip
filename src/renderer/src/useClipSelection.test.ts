import { expect, it } from "vitest";
import { pickClips } from "./useClipSelection";

const order = ["1", "2", "3", "4", "5", "6"];
const picked = (...clicks: [id: string, range?: boolean][]) =>
   [...clicks.reduce<ReadonlySet<string>>((ids, [id, range = false]) => pickClips(ids, order, id, range), new Set())].sort().join("");

it("picks one clip when there is no selection to extend", () => {
   expect(picked(["4", true])).toBe("4");
   expect(picked(["3"], ["3"], ["5", true])).toBe("5");
   expect(picked(["4", true], ["6", true])).toBe("456");
});

it("starts a range at the last picked clip that is still selected", () => {
   expect(picked(["2"], ["4", true])).toBe("234");
   expect(picked(["5"], ["3", true])).toBe("345");
   expect(picked(["2"], ["6"], ["6"], ["4", true])).toBe("234");
});

it("ignores a picked clip that no longer shows", () => {
   expect([...pickClips(new Set(["hidden"]), order, "2", true)].sort()).toEqual(["2", "hidden"]);
});
