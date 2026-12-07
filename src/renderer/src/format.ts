export const formatSize = (bytes: number): string => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${(bytes / 1e6).toFixed(1)} MB`);
export const formatTime = (seconds: number): string => {
   const whole = Math.max(0, Math.floor(seconds));
   return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
};
export const folderName = (path: string): string => path.split(/[\\/]/).filter(Boolean).at(-1) ?? "Choose a folder";
const clipDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const datedClip = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
/** "5m ago", "3h ago", then the date. A date from another year says which, so last year's clips don't read as this year's. */
export const age = (timestamp: number, now = Date.now()): string => {
   const minutes = Math.max(0, (now - timestamp) / 60000);
   if (minutes < 1) return "Just now";
   if (minutes < 60) return `${Math.floor(minutes)}m ago`;
   if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
   const date = new Date(timestamp);
   if (Number.isNaN(date.getTime())) return "Unknown date";
   return (date.getFullYear() === new Date(now).getFullYear() ? clipDate : datedClip).format(date);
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
