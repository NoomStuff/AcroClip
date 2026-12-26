import { memoize } from "../../shared/memoize";
export const formatSize = (bytes: number): string => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${(bytes / 1e6).toFixed(1)} MB`);
export const formatTime = (seconds: number): string => {
   const whole = Math.max(0, Math.floor(seconds));
   return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
};
export const folderName = (path: string): string => path.split(/[\\/]/).filter(Boolean).at(-1) ?? "Choose a folder";
const clipDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const datedClip = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
const inYearOf = (date: Date, now: number) => date.getFullYear() === new Date(now).getFullYear();
/** "3h ago", "Yesterday", "Monday", then the date. The hours run on past midnight, so a late session doesn't turn into yesterday halfway. */
export const age = (timestamp: number, now = Date.now(), locale?: string): string => {
   const minutes = Math.max(0, (now - timestamp) / 60000);
   if (minutes < 1) return "Just now";
   if (minutes < 60) return `${Math.floor(minutes)}m ago`;
   const date = new Date(timestamp);
   if (Number.isNaN(date.getTime())) return "Unknown date";
   const daysAgo = Math.round((startOfDay(now) - startOfDay(timestamp)) / 86_400_000);
   if (daysAgo === 0 || minutes < 360) return `${Math.floor(minutes / 60)}h ago`;
   if (daysAgo === 1) return "Yesterday";
   if (daysAgo < 7) return dateFormat(locale, { weekday: "long" }).format(date);
   return (inYearOf(date, now) ? clipDate : datedClip).format(date);
};
/** The exact date and time, with the year only when it isn't this one. */
export const dateAndTime = (timestamp: number, now = Date.now(), locale?: string): string => {
   const date = new Date(timestamp);
   const year = inYearOf(date, now) ? {} : ({ year: "numeric" } as const);
   return dateFormat(locale, { day: "numeric", month: "short", ...year, hour: "2-digit", minute: "2-digit" }).format(date);
};

const relativeTime = new Intl.RelativeTimeFormat("en", { numeric: "always" });
export function timeAgo(timestamp: number, now = Date.now()): string {
   const seconds = Math.max(0, (now - timestamp) / 1000);
   for (const [unit, length] of [
      ["year", 31_536_000],
      ["month", 2_592_000],
      ["week", 604_800],
      ["day", 86_400],
      ["hour", 3600],
      ["minute", 60],
   ] as const) {
      if (seconds >= length) return relativeTime.format(-Math.floor(seconds / length), unit);
   }
   return "just now";
}

/** "45s", "12m", "3h 20m", "2d 4h": the two largest units, for totals that span seconds to days. */
export function formatDuration(seconds: number): string {
   const whole = Math.max(0, Math.round(seconds));
   if (whole < 60) return `${whole}s`;
   const minutes = Math.floor(whole / 60);
   if (minutes < 60) return `${minutes}m`;
   const hours = Math.floor(minutes / 60);
   if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
   return hours % 24 ? `${Math.floor(hours / 24)}d ${hours % 24}h` : `${Math.floor(hours / 24)}d`;
}
export const countClips = (count: number): string => `${count} ${count === 1 ? "clip" : "clips"}`;

let day = { start: 0, end: 0 };
/** Midnight at the start of a local day. Clips mostly come in order, so the last day is kept. */
export function startOfDay(time: number): number {
   if (!(time >= day.start && time < day.end)) {
      const date = new Date(time);
      const [year, month, number] = [date.getFullYear(), date.getMonth(), date.getDate()];
      day = { start: new Date(year, month, number).getTime(), end: new Date(year, month, number + 1).getTime() };
   }
   return day.start;
}

const formatFor = memoize((key: string) => {
   const [locale, options] = JSON.parse(key) as [string | null, Intl.DateTimeFormatOptions];
   return new Intl.DateTimeFormat(locale ?? undefined, options);
});
/** A date format from a locale and options. Making one is slow, so they're kept. */
export const dateFormat = (locale: string | undefined, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat =>
   formatFor(JSON.stringify([locale ?? null, options]));
