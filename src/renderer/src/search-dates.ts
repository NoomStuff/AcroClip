import { memoize } from "../../shared/memoize";

/** From the first moment up to, not including, the second. */
type TimeRange = readonly [from: number, to: number];

type Part = "month" | "weekday";
const namesIn = (locale: string | undefined): Record<Part, string[]> => {
   const list = (part: Part, length: number, date: (index: number) => Date) => {
      const format = new Intl.DateTimeFormat(locale, { [part]: "long" });
      return Array.from({ length }, (_, index) => format.format(date(index)).toLowerCase());
   };
   return {
      month: list("month", 12, (index) => new Date(2023, index, 1)),
      // 1 January 2023 was a Sunday, so weekdays come out in the order getDay uses.
      weekday: list("weekday", 7, (index) => new Date(2023, 0, 1 + index)),
   };
};
const names = memoize(namesIn);
const indexOf = (word: string, part: Part, locale: string | undefined): number => {
   for (const list of [names("en")[part], names(locale)[part]]) {
      const found = list.findIndex((name) => name.startsWith(word));
      if (found >= 0) return found;
   }
   return -1;
};

/** Reads `today`, `yesterday`, `friday`, `december`, `december 2025`, `2026`, `2026-12`, `2026-12-21` and `7d`. */
export function parseDate(value: string, now: Date, locale?: string): TimeRange | null {
   const year = now.getFullYear();
   const month = now.getMonth();
   const date = now.getDate();
   const day = (at: Date): TimeRange => [at.getTime(), new Date(at.getFullYear(), at.getMonth(), at.getDate() + 1).getTime()];
   const wholeMonth = (y: number, m: number): TimeRange => [new Date(y, m, 1).getTime(), new Date(y, m + 1, 1).getTime()];
   const ago = /^(\d{1,4})([hdwmy])$/.exec(value);
   if (ago) {
      const count = Number(ago[1]);
      const from = new Date(now);
      if (ago[2] === "h") from.setHours(from.getHours() - count);
      else if (ago[2] === "m") from.setMonth(month - count);
      else if (ago[2] === "y") from.setFullYear(year - count);
      else from.setDate(date - count * (ago[2] === "w" ? 7 : 1));
      return [from.getTime(), Infinity];
   }
   const iso = /^(\d{4})(?:-(\d{1,2})(?:-(\d{1,2}))?)?$/.exec(value);
   if (iso) {
      const [y, m, d] = [Number(iso[1]), Number(iso[2] ?? 1) - 1, Number(iso[3] ?? 1)];
      const at = new Date(y, m, d);
      if (at.getMonth() !== m || at.getDate() !== d) return null;
      if (iso[3]) return day(at);
      return iso[2] ? wholeMonth(y, m) : [at.getTime(), new Date(y + 1, 0, 1).getTime()];
   }
   const [, word, atYear] = /^(\p{L}+)[ -]?(\d{4})?$/u.exec(value) ?? [];
   if (!word) return null;
   if (!atYear) {
      if ("today".startsWith(word)) return day(new Date(year, month, date));
      if ("yesterday".startsWith(word)) return day(new Date(year, month, date - 1));
      const weekday = word.length > 1 ? indexOf(word, "weekday", locale) : -1;
      if (weekday >= 0) return day(new Date(year, month, date - ((now.getDay() - weekday + 7) % 7)));
   }
   const named = indexOf(word, "month", locale);
   if (named < 0) return null;
   return wholeMonth(atYear ? Number(atYear) : named > month ? year - 1 : year, named);
}
