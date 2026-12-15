import {
   Archive,
   BookOpen,
   CalendarCheck,
   Compass,
   Eye,
   Hourglass,
   Tags,
   Timer,
   CalendarDays,
   Gem,
   Heart,
   Moon,
   Repeat,
   Send,
   Sparkles,
   Sunrise,
   Trash2,
   Zap,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { Category, Clip } from "../../shared/types";
import type { StatsSummary } from "../../shared/stats-summary";
import { hexHue, toneNames, tones, type Tone } from "../../shared/palette";

export type Page = "overview" | "highlights" | "library";
export const pages: { value: Page; label: string }[] = [
   { value: "overview", label: "Overview" },
   { value: "highlights", label: "Highlights" },
   { value: "library", label: "Library" },
];
export type Range = "week" | "month" | "year" | "all";
export const ranges: { value: Range; label: string; days?: number }[] = [
   { value: "week", label: "7 days", days: 7 },
   { value: "month", label: "30 days", days: 30 },
   { value: "year", label: "12 months", days: 365 },
   { value: "all", label: "All time" },
];
export const day = 86_400_000;
export const today = () => {
   const now = new Date();
   return new Date(now.getFullYear(), now.getMonth(), now.getDate());
};
export const addDays = (date: Date, days: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
export const rangeDays = (range: Range) => ranges.find((item) => item.value === range)?.days;
export const rangeStart = (range: Range) => {
   if (range === "year") return yearStart().getTime();
   const days = rangeDays(range);
   return days ? addDays(today(), 1 - days).getTime() : undefined;
};
export const pad = (value: number) => String(value).padStart(2, "0");
export const dayKey = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
export const monthKey = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}`;
export const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString()} ${count === 1 ? one : many}`;
export const clipCount = (count: number) => plural(count, "clip");
export const percent = (fraction: number) => (fraction > 0 && fraction < 0.005 ? "<1%" : `${Math.round(fraction * 100)}%`);
export const weekdayOrder = [1, 2, 3, 4, 5, 6, 0];
export const weekdayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const weekdayLong = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const cellDate = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
const dayDate = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" });
export const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
export const monthName = new Intl.DateTimeFormat(undefined, { month: "short" });
const shortMonth = (date: Date) => monthName.format(date).replace(/^Sept$/, "Sep");
export const monthYear = new Intl.DateTimeFormat(undefined, { month: "short", year: "numeric" });
/** Validated for the dark surface: neighbours stay apart for color-blind readers. Games past it fold into Other. */
const gamePalette = (["blue", "mint", "gold", "coral", "pink", "red"] as const).map((tone) => tones[tone]);
export const otherColor = "#57545e";
export const desktopColor = tones.lavender;
export const isDesktop = (name: string) => gameName(name) === "desktop";
/** The tag colors, so the page isn't one accent throughout. */
export const toneOrder = toneNames;
const traitLooks: Record<string, { icon: LucideIcon; tone: Tone }> = {
   night: { icon: Moon, tone: "lavender" },
   morning: { icon: Sunrise, tone: "gold" },
   weekend: { icon: CalendarDays, tone: "coral" },
   trigger: { icon: Zap, tone: "gold" },
   picky: { icon: Gem, tone: "mint" },
   rewatcher: { icon: Repeat, tone: "pink" },
   loyal: { icon: Heart, tone: "coral" },
   archivist: { icon: Archive, tone: "blue" },
   tidy: { icon: Trash2, tone: "coral" },
   sharer: { icon: Send, tone: "mint" },
   marathon: { icon: Hourglass, tone: "blue" },
   storyteller: { icon: BookOpen, tone: "lavender" },
   snappy: { icon: Timer, tone: "gold" },
   explorer: { icon: Compass, tone: "mint" },
   organizer: { icon: Tags, tone: "pink" },
   regular: { icon: CalendarCheck, tone: "blue" },
   completionist: { icon: Eye, tone: "lavender" },
};
export const traitLook = (id: string) => traitLooks[id] ?? { icon: Sparkles, tone: "lavender" as Tone };
export const recordTones: Record<string, Tone> = { "best-day": "gold", streak: "coral", session: "blue", month: "mint" };
export const recordOrder = ["best-day", "streak", "session", "month", "worthy"];
/** Record cards on four columns, the first one large: spans per card for each count. */
export const recordSpans: Record<number, Array<[number, number]>> = {
   1: [[4, 1]],
   2: [
      [2, 1],
      [2, 1],
   ],
   3: [
      [2, 2],
      [2, 1],
      [2, 1],
   ],
   4: [
      [2, 2],
      [1, 1],
      [1, 1],
      [2, 1],
   ],
   5: [
      [2, 2],
      [1, 1],
      [1, 1],
      [1, 1],
      [1, 1],
   ],
};
/** Below these many saves, a section says what it needs instead of drawing noise. */
export const minimums = { style: 5, rhythm: 8, fates: 5, records: 10 };
export interface StatsState {
   clips: Clip[];
   applicationIcons: Record<string, string>;
   categories: Category[];
}
export type OpenGame = (name: string) => (() => void) | undefined;
export type OpenClip = (clip: Clip, queue?: undefined, options?: { play: number }) => void;
export interface Data {
   range: Range;
   summary: StatsSummary;
}
export interface GameLooks {
   color: (name: string) => string | undefined;
   /** The library's key for a game, which its icon is stored under. The history only knows the name. */
   iconKey: (name: string, key: string) => string;
}
export const gameName = (name: string) => name.trim().toLowerCase();
const hueOf = (color: string) => Number(/^hsl\((\d+)/.exec(color)?.[1] ?? NaN);
/** Hues closer than this read as the same color in a legend. */
const HUE_GAP = 24;
/** How far an icon's hue may move to clear another game's before it counts as a different color. */
const nudges = [0, ...[4, 8, 12, 16, 20, 24, 28, 32].flatMap((step) => [step, -step])];
const hueDistance = (a: number, b: number) => {
   const difference = Math.abs(a - b) % 360;
   return Math.min(difference, 360 - difference);
};
/**
 * Colors follow the game, ranked by the whole library, so a range change never repaints one. A game takes its icon's
 * color, nudged a little when an earlier game holds a close hue. An icon without a clear color, or one that would have
 * to move too far, takes a free tone instead. Desktop's lavender is held back from games.
 */
export function gameLooks(summary: StatsSummary | undefined, sampled: Record<string, string>): GameLooks {
   const colors = new Map<string, string>();
   const keys = new Map<string, string>();
   const hues: number[] = [hexHue(desktopColor)];
   const free = (hue: number) => !hues.some((other) => hueDistance(other, hue) < HUE_GAP);
   const paint = (name: string, key: string) => {
      if (colors.has(gameName(name)) || colors.size >= gamePalette.length) return;
      const icon = sampled[key];
      const hue = icon ? hueOf(icon) : NaN;
      const nudged = Number.isNaN(hue) ? undefined : nudges.map((step) => (hue + step + 360) % 360).find(free);
      if (icon && nudged !== undefined) {
         hues.push(nudged);
         colors.set(gameName(name), icon.replace(/^hsl\(\d+/, `hsl(${nudged}`));
         return;
      }
      const taken = new Set(colors.values());
      const tone = gamePalette.find((color) => !taken.has(color) && free(hexHue(color))) ?? gamePalette.find((color) => !taken.has(color)) ?? otherColor;
      hues.push(hexHue(tone));
      colors.set(gameName(name), tone);
   };
   for (const entry of summary?.library.applications ?? []) {
      keys.set(gameName(entry.name), entry.key);
      paint(entry.name, entry.key);
   }
   for (const entry of summary?.applications ?? []) paint(entry.name, keys.get(gameName(entry.name)) ?? entry.key);
   return { color: (name) => (isDesktop(name) ? desktopColor : colors.get(gameName(name))), iconKey: (name, key) => keys.get(gameName(name)) ?? key };
}
export const scopeText = (range: Range, since: number | null) =>
   range === "week"
      ? "in the last 7 days"
      : range === "month"
        ? "in the last 30 days"
        : range === "year"
          ? "in the last year"
          : since === null
            ? "so far"
            : `since ${monthYear.format(since)}`;

/* Time buckets: days for a week or month, weeks for a year, months for all time */
export interface Bucket {
   start: number;
   end: number;
   name: string;
   tick?: string;
}
/** All time is always a line: days for a young history, weeks up to half a year, months beyond. */
const DAILY_UP_TO = 60;
const WEEKLY_UP_TO = 26;
/** The 12 month heatmap runs in whole weeks, from the Monday 52 weeks before this week's. */
function yearStart() {
   const end = today();
   return addDays(end, -((end.getDay() + 6) % 7) - 52 * 7);
}
export function timeBuckets(view: Range, since: number | null): Bucket[] {
   const end = today();
   if (view === "week" || view === "month") {
      const length = view === "week" ? 7 : 30;
      return Array.from({ length }, (_, index) => {
         const date = addDays(end, index - length + 1);
         const tick = view === "week" ? weekdayNames[date.getDay()] : index % 7 === 0 ? shortDate.format(date) : undefined;
         return { start: date.getTime(), end: addDays(date, 1).getTime(), name: dayDate.format(date), ...(tick ? { tick } : {}) };
      });
   }
   if (view === "year") {
      const first = yearStart();
      return Array.from({ length: 53 }, (_, index) => {
         const date = addDays(first, index * 7);
         return { start: date.getTime(), end: addDays(date, 7).getTime(), name: `Week of ${shortDate.format(date)}` };
      });
   }
   const first = since === null ? end : new Date(since);
   const firstDay = new Date(first.getFullYear(), first.getMonth(), first.getDate());
   const historyDays = Math.round((end.getTime() - firstDay.getTime()) / day) + 1;
   if (historyDays <= DAILY_UP_TO) {
      const length = Math.max(7, historyDays);
      return Array.from({ length }, (_, index) => {
         const date = addDays(end, index - length + 1);
         return {
            start: date.getTime(),
            end: addDays(date, 1).getTime(),
            name: dayDate.format(date),
            ...(index % 7 === 0 ? { tick: shortDate.format(date) } : {}),
         };
      });
   }
   const firstWeek = addDays(new Date(first.getFullYear(), first.getMonth(), first.getDate()), -((first.getDay() + 6) % 7));
   const weeks = Math.floor((end.getTime() - firstWeek.getTime()) / (7 * day)) + 1;
   if (weeks <= WEEKLY_UP_TO)
      return Array.from({ length: weeks }, (_, index) => {
         const date = addDays(firstWeek, index * 7);
         const month = addDays(date, 6).getDate() <= 7 || index === 0;
         return {
            start: date.getTime(),
            end: addDays(date, 7).getTime(),
            name: `Week of ${shortDate.format(date)}`,
            ...(month ? { tick: shortMonth(addDays(date, 6)) } : {}),
         };
      });
   const months: Date[] = [];
   for (let date = new Date(first.getFullYear(), first.getMonth()); date <= end; date = new Date(date.getFullYear(), date.getMonth() + 1)) months.push(date);
   const ticks = new Map(monthTicks(months).map((tick) => [tick.index, tick.label]));
   return months.map((date, index) => ({
      start: date.getTime(),
      end: new Date(date.getFullYear(), date.getMonth() + 1).getTime(),
      name: monthYear.format(date),
      ...(ticks.has(index) ? { tick: ticks.get(index)! } : {}),
   }));
}
/** Every month for a year or less, else every quarter. January carries the year instead of its name. */
export function monthTicks(months: Date[]): Array<{ index: number; label: string }> {
   const every = months.length > 14 ? 3 : 1;
   return months.flatMap((date, index) => {
      if (date.getMonth() === 0) return [{ index, label: String(date.getFullYear()) }];
      return date.getMonth() % every === 0 ? [{ index, label: shortMonth(date) }] : [];
   });
}
export function bucketSums(buckets: Bucket[], days: StatsSummary["days"], pick: (entry: StatsSummary["days"][number]) => number) {
   const sums = buckets.map(() => 0);
   for (const entry of days) {
      const [year, month, date] = entry.date.split("-").map(Number) as [number, number, number];
      const at = new Date(year, month - 1, date).getTime();
      const index = buckets.findIndex((bucket) => at >= bucket.start && at < bucket.end);
      if (index >= 0) sums[index]! += pick(entry);
   }
   return sums;
}
const clipTime = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
/** A name the app stamped with a date reads as the game and when; a name the user chose stays as it is. */
export const clipTitle = (clip: Clip) => (/\d{4}-\d{2}-\d{2}/.test(clip.name) ? `${clip.source || "Clip"}, ${clipTime.format(clip.createdAt)}` : clip.name);
