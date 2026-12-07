import type { StatsSummary } from "../../shared/stats-summary";
import { formatDuration } from "./format";

/**
 * Readings of the stats summary that no single counter answers: a profile of how someone clips,
 * and records that combine several counters.
 */

export interface Trait {
   id: string;
   title: string;
   detail: string;
}
export interface Insight {
   id: string;
   label: string;
   value: string;
   detail?: string;
   /** What's normal next to the record, as a share of it. */
   usual?: { fraction: number; text: string };
   /** The application key of the game a record is about. */
   game?: string;
}

const percent = (fraction: number) => `${fraction < 0.1 && fraction > 0 ? (fraction * 100).toFixed(1) : Math.round(fraction * 100)}%`;
const share = (values: number[], picked: number[]) => {
   const total = values.reduce((sum, value) => sum + value, 0);
   return total ? picked.reduce((sum, index) => sum + values[index]!, 0) / total : 0;
};
const multiplier = (value: number) => `${value >= 10 ? Math.round(value) : value.toFixed(1)}×`;
const dateFormat = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
const monthFormat = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" });
export const localDate = (date: string) => {
   const [year, month, day] = date.split("-").map(Number) as [number, number, number];
   return new Date(year, month - 1, day);
};
const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString()} ${count === 1 ? one : many}`;

/** How someone clips, strongest first. Needs a handful of saves before it says anything. */
export function clipperTraits(summary: StatsSummary): Trait[] {
   const { saves, hours, weekdays, watching, cleanup, library } = summary;
   if (saves.moments < 5) return [];
   const traits: Array<{ strength: number; trait: Trait }> = [];
   const add = (strength: number, id: string, title: string, detail: string) => traits.push({ strength, trait: { id, title, detail } });
   const night = share(hours.moments, [22, 23, 0, 1, 2, 3, 4]);
   if (night >= 0.4) add(night, "night", "Night owl", `${percent(night)} of your clips are saved between 22:00 and 05:00.`);
   const morning = share(hours.moments, [5, 6, 7, 8, 9]);
   if (morning >= 0.3) add(morning, "morning", "Early bird", `${percent(morning)} of your clips are saved before 10:00.`);
   const weekend = share(weekdays.moments, [0, 6]);
   if (weekend >= 0.5) add(weekend, "weekend", "Weekend warrior", `${percent(weekend)} of your clips land on a Saturday or Sunday.`);
   const rate = saves.perCaptureHour;
   if (rate !== null && rate >= 6) add(Math.min(1, rate / 12), "trigger", "Trigger happy", `You save ${rate.toFixed(1)} clips for every hour of capture.`);
   if (rate !== null && rate > 0 && rate <= 0.5 && saves.moments >= 10)
      add(0.6, "picky", "Picky", `One clip every ${formatDuration(3600 / rate)} of capture. Only the good stuff.`);
   const rewatch = saves.savedSeconds ? watching.seconds / saves.savedSeconds : 0;
   if (rewatch >= 2) add(Math.min(1, rewatch / 5), "rewatcher", "Rewatcher", `You've watched your clips ${multiplier(rewatch)} over.`);
   const top = summary.applications[0];
   const loyalty = top ? top.moments / saves.moments : 0;
   if (top && loyalty >= 0.75 && saves.moments >= 10) add(loyalty * 0.9, "loyal", "Loyalist", `${percent(loyalty)} of your clips come from ${top.name}.`);
   if (cleanup.keepRate.all !== null && cleanup.keepRate.all >= 0.95 && library.clips >= 20)
      add(0.5, "archivist", "Archivist", "You keep almost every clip you save.");
   if (cleanup.keepRate.all !== null && cleanup.keepRate.all <= 0.5)
      add(1 - cleanup.keepRate.all, "tidy", "Ruthless editor", `Only ${percent(cleanup.keepRate.all)} of your clips make the cut. The rest get deleted.`);
   const shared = summary.sharing.shareables + summary.sharing.copies.clipboard + summary.sharing.copies.drag;
   if (shared >= saves.moments * 0.5 && saves.moments >= 10) add(0.7, "sharer", "Sharer", `You've shared or copied ${plural(shared, "clip")}.`);
   const { capture } = summary;
   const session = capture.sessions >= 3 ? capture.seconds / capture.sessions : 0;
   if (session >= 2 * 3600) add(Math.min(0.9, session / (5 * 3600)), "marathon", "Marathoner", `Your sessions run ${formatDuration(session)} on average.`);
   const length = saves.averageClipSeconds ?? 0;
   if (length >= 90) add(0.55, "storyteller", "Storyteller", `Your clips run ${formatDuration(length)} on average.`);
   if (length > 0 && length <= 20) add(0.55, "snappy", "Short and sweet", `Your clips run ${formatDuration(length)} on average.`);
   const games = summary.applications.filter((entry) => entry.moments > 0).length;
   if (games >= 5 && loyalty < 0.4) add(Math.min(0.8, games / 12), "explorer", "Explorer", `Your clips come from ${games} different games.`);
   if (summary.actions.tag >= saves.moments * 0.3 && saves.moments >= 10)
      add(0.6, "organizer", "Organizer", `You've added ${plural(summary.actions.tag, "tag")} to your clips.`);
   const tracked = summary.historyStart === null ? 0 : Math.ceil((Date.now() - summary.historyStart) / 86_400_000);
   if (tracked >= 14 && summary.activeDays / tracked >= 0.5)
      add((summary.activeDays / tracked) * 0.8, "regular", "Regular", `You've clipped on ${percent(summary.activeDays / tracked)} of days.`);
   const seen = saves.newClips ? watching.clipsViewed / saves.newClips : 0;
   if (seen >= 0.8 && saves.newClips >= 10) add(0.6, "completionist", "Completionist", `You've watched ${percent(Math.min(1, seen))} of the clips you saved.`);
   return traits.sort((a, b) => b.strength - a.strength).map((entry) => entry.trait);
}

/** Records from the usage history, each next to what's usual for the same measure. */
export function statsInsights(summary: StatsSummary): Insight[] {
   const { capture, records, saves, streaks } = summary;
   const insights: Insight[] = [];
   const fraction = (usual: number, record: number) => (record > 0 ? Math.min(1, usual / record) : 0);

   if (records.bestDay && records.bestDay.moments > 1 && summary.activeDays) {
      const average = saves.moments / summary.activeDays;
      insights.push({
         id: "best-day",
         label: "Best day",
         value: plural(records.bestDay.moments, "clip"),
         detail: dateFormat.format(localDate(records.bestDay.date)),
         usual: { fraction: fraction(average, records.bestDay.moments), text: `${average.toFixed(1)} on an average active day` },
      });
   }
   if (streaks.longest > 1)
      insights.push({
         id: "streak",
         label: "Longest streak",
         value: plural(streaks.longest, "day"),
         usual: {
            fraction: fraction(streaks.current, streaks.longest),
            text:
               streaks.current === streaks.longest
                  ? "You're on it right now"
                  : streaks.current
                    ? `Current streak: ${plural(streaks.current, "day")}`
                    : "No streak going right now",
         },
      });
   const worthy = summary.applications
      .filter((entry) => entry.captureSeconds >= 1800 && entry.moments >= 3)
      .map((entry) => ({ entry, rate: entry.moments / (entry.captureSeconds / 3600) }))
      .sort((a, b) => b.rate - a.rate)[0];
   if (worthy && saves.perCaptureHour !== null && summary.applications.filter((entry) => entry.captureSeconds >= 1800).length > 1)
      insights.push({
         id: "worthy",
         label: "Most clips per hour",
         value: worthy.entry.name,
         game: worthy.entry.key,
         usual: {
            fraction: fraction(saves.perCaptureHour, worthy.rate),
            text: `${worthy.rate.toFixed(1)} an hour · ${saves.perCaptureHour.toFixed(1)} across all games`,
         },
      });
   const months = new Map<string, number>();
   for (const entry of summary.days) months.set(entry.date.slice(0, 7), (months.get(entry.date.slice(0, 7)) ?? 0) + entry.moments);
   const [bestMonth, monthClips] = [...months].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0] ?? ["", 0];
   const activeMonths = [...months.values()].filter(Boolean);
   if (activeMonths.length >= 3 && monthClips > 0) {
      const average = activeMonths.reduce((sum, count) => sum + count, 0) / activeMonths.length;
      insights.push({
         id: "month",
         label: "Best month",
         value: plural(monthClips, "clip"),
         detail: monthFormat.format(localDate(`${bestMonth}-01`)),
         usual: { fraction: fraction(average, monthClips), text: `${Math.round(average)} in an average month` },
      });
   }
   if (capture.longestSessionSeconds >= 60 && capture.sessions) {
      const average = capture.seconds / capture.sessions;
      insights.push({
         id: "session",
         label: "Longest session",
         value: formatDuration(capture.longestSessionSeconds),
         usual: { fraction: fraction(average, capture.longestSessionSeconds), text: `Average session: ${formatDuration(average)}` },
      });
   }
   return insights;
}

export function hourPeak(values: number[]): number | null {
   const peak = values.reduce((best, value, index) => (value > values[best]! ? index : best), 0);
   return values[peak] ? peak : null;
}
