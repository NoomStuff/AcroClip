import { expect, it } from "vitest";
import { age } from "./format";

const at = (month: number, day: number, hour: number, minute = 0, year = 2026) => new Date(year, month - 1, day, hour, minute).getTime();

it("says yesterday and falls back to the date", () => {
   const name = (time: number) => age(time, at(12, 26, 23));
   expect([at(12, 26, 22, 40), at(12, 26, 8), at(12, 25, 23, 30), at(12, 25, 1)].map(name)).toEqual(["20m ago", "15h ago", "Yesterday", "Yesterday"]);
   expect(name(at(12, 24, 23))).toMatch(/24/);
   expect(name(at(12, 24, 23))).not.toMatch(/2026/);
   expect(name(at(12, 24, 23, 0, 2025))).toMatch(/2025/);
});

it("keeps counting hours past midnight during a late session", () => {
   const now = at(12, 26, 1, 30);
   expect(age(at(12, 25, 22), now)).toBe("3h ago");
   expect(age(at(12, 25, 18), now)).toBe("Yesterday");
});
