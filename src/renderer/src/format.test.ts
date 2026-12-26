import { expect, it } from "vitest";
import { age, dateAndTime } from "./format";

const at = (month: number, day: number, hour: number, minute = 0, year = 2026) => new Date(year, month - 1, day, hour, minute).getTime();

it("names recent days and falls back to the date", () => {
   const now = at(12, 26, 23);
   const name = (time: number) => age(time, now, "en-GB");
   expect([at(12, 26, 22, 40), at(12, 26, 8), at(12, 25, 23, 30), at(12, 25, 1), at(12, 24, 23), at(12, 20, 1)].map(name)).toEqual([
      "20m ago",
      "15h ago",
      "Yesterday",
      "Yesterday",
      "Thursday",
      "Sunday",
   ]);
   expect(name(at(12, 19, 23))).toMatch(/19/);
   expect(name(at(12, 19, 23))).not.toMatch(/2026/);
   expect(name(at(12, 19, 23, 0, 2025))).toMatch(/2025/);
});

it("keeps counting hours past midnight during a late session", () => {
   const now = at(12, 26, 1, 30);
   expect(age(at(12, 25, 22), now)).toBe("3h ago");
   expect(age(at(12, 25, 18), now)).toBe("Yesterday");
});

it("adds the year to an exact date only when it is another one", () => {
   const now = at(12, 26, 23);
   expect(dateAndTime(at(3, 25, 22, 24), now, "en-GB")).toBe("25 Mar, 22:24");
   expect(dateAndTime(at(3, 25, 22, 24, 2025), now, "en-GB")).toBe("25 Mar 2025, 22:24");
});
