import type { StatsSummary } from "../../shared/stats-summary";
import { formatDuration, formatSize } from "./format";

/**
 * Readings of the stats summary that no single counter answers: a profile of how someone clips,
 * and facts that combine the usage history with the library's own metadata.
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
   detail: string;
}
export interface InsightNames {
   tag: (id: string) => string | undefined;
   setting: (key: string) => string | undefined;
}

const percent = (fraction: number) => `${fraction < 0.1 && fraction > 0 ? (fraction * 100).toFixed(1) : Math.round(fraction * 100)}%`;
const share = (values: number[], picked: number[]) => {
   const total = values.reduce((sum, value) => sum + value, 0);
   return total ? picked.reduce((sum, index) => sum + values[index]!, 0) / total : 0;
};
const multiplier = (value: number) => `${value >= 10 ? Math.round(value) : value.toFixed(1)}×`;
const dateFormat = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
const monthFormat = new Intl.DateTimeFormat(undefined, { month: "short", year: "numeric" });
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
   const games = summary.applications.filter((entry) => entry.moments >= 3).length;
   if (games >= 5) add(Math.min(1, games / 10), "variety", "Variety player", `You've clipped ${games} different games.`);
   if (cleanup.keepRate.all !== null && cleanup.keepRate.all >= 0.95 && library.clips >= 20)
      add(0.5, "archivist", "Archivist", "You keep almost every clip you save.");
   if (cleanup.keepRate.all !== null && cleanup.keepRate.all <= 0.5)
      add(1 - cleanup.keepRate.all, "tidy", "Declutterer", `You've deleted ${percent(1 - cleanup.keepRate.all)} of the clips you saved.`);
   const tagged = library.clips ? library.tagged / library.clips : 0;
   if (tagged >= 0.5 && library.clips >= 10) add(tagged * 0.8, "curator", "Curator", `${percent(tagged)} of your clips have a tag.`);
   const shared = summary.sharing.shareables + summary.sharing.copies.clipboard + summary.sharing.copies.drag;
   if (shared >= saves.moments * 0.5 && saves.moments >= 10) add(0.7, "sharer", "Sharer", `You've shared or copied ${plural(shared, "clip")}.`);
   return traits.sort((a, b) => b.strength - a.strength).map((entry) => entry.trait);
}

export function statsInsights(summary: StatsSummary, names: InsightNames): Insight[] {
   const { capture, saves, watching, library, records, sharing, cleanup, app } = summary;
   const insights: Insight[] = [];
   const add = (id: string, label: string, value: string, detail: string) => insights.push({ id, label, value, detail });

   if (capture.seconds >= 600 && saves.savedSeconds > 0)
      add(
         "kept",
         "Capture kept",
         percent(Math.min(1, saves.savedSeconds / capture.seconds)),
         `${formatDuration(saves.savedSeconds)} saved out of ${formatDuration(capture.seconds)} captured.`
      );
   if (saves.savedSeconds > 0 && watching.seconds >= saves.savedSeconds)
      add(
         "rewatch",
         "Watched over",
         multiplier(watching.seconds / saves.savedSeconds),
         `${formatDuration(watching.seconds)} watching ${formatDuration(saves.savedSeconds)} of clips.`
      );
   const worthy = summary.applications
      .filter((entry) => entry.captureSeconds >= 1800 && entry.moments >= 3)
      .map((entry) => ({ entry, rate: entry.moments / (entry.captureSeconds / 3600) }))
      .sort((a, b) => b.rate - a.rate)[0];
   if (worthy && summary.applications.filter((entry) => entry.captureSeconds >= 1800).length > 1)
      add("worthy", "Most clip-worthy", worthy.entry.name, `${worthy.rate.toFixed(1)} clips per hour played, more than any other game.`);
   const peak = hourPeak(summary.hours.moments);
   if (peak !== null && saves.moments >= 5) add("prime", "Prime time", `${String(peak).padStart(2, "0")}:00`, "The hour you save the most clips.");
   if (records.bestDay && records.bestDay.moments > 1)
      add("best-day", "Best day", plural(records.bestDay.moments, "clip"), dateFormat.format(localDate(records.bestDay.date)));
   if (records.quickestFollowUpSeconds !== null)
      add(
         "follow-up",
         "Back to back",
         records.quickestFollowUpSeconds < 1 ? "<1s" : formatDuration(records.quickestFollowUpSeconds),
         "The shortest gap between two saves."
      );
   if (saves.latency)
      add(
         "latency",
         "Fastest save",
         `${saves.latency.fastest.toLocaleString()} ms`,
         `Usually ${saves.latency.median.toLocaleString()} ms from shortcut to file.`
      );
   if (summary.streaks.longest > 1) add("streak", "Longest streak", plural(summary.streaks.longest, "day"), "Saving at least one clip every day.");
   if (records.longestBreakDays !== null && records.longestBreakDays >= 3)
      add("break", "Longest break", plural(records.longestBreakDays, "day"), "Between two days with clips.");
   if (capture.longestSessionSeconds >= 60) add("session", "Longest session", formatDuration(capture.longestSessionSeconds), "Capturing without a break.");
   if (saves.bufferUse !== null) add("buffer", "Clip length used", percent(saves.bufferUse), "How much of the clip length a save fills, on average.");
   if (library.seconds > 0)
      add("binge", "Watch it all", formatDuration(library.seconds), `Every clip back to back, all ${library.clips.toLocaleString()} of them.`);
   if (library.bytes > 0)
      add("floppies", "Library size", formatSize(library.bytes), `About ${Math.ceil(library.bytes / 1_474_560).toLocaleString()} floppy disks.`);
   const resolution = library.resolutions[0];
   if (resolution && library.clips) {
      const fps = library.frameRates[0];
      add(
         "format",
         "Usual format",
         `${resolution.height}p${fps ? fps.fps : ""}`,
         `${percent(resolution.clips / library.clips)} of clips are ${resolution.height}p${fps ? `, ${percent(fps.clips / library.clips)} run at ${fps.fps} fps` : ""}.`
      );
   }
   const tag = library.tags.map((entry) => ({ ...entry, name: names.tag(entry.id) })).find((entry) => entry.name);
   if (tag?.name) add("tag", "Favorite tag", tag.name, `On ${plural(tag.clips, "clip")}.`);
   const folders = library.folders.filter((entry) => entry.folder);
   if (folders[0]) add("folder", "Busiest folder", folders[0].folder.split("/").at(-1)!, `Holds ${plural(folders[0].clips, "clip")}.`);
   if (library.unwatched > 0) add("backlog", "Unwatched", library.unwatched.toLocaleString(), "Clips you haven't opened yet.");
   if (cleanup.deletedUnwatched > 0) add("unseen", "Deleted unseen", cleanup.deletedUnwatched.toLocaleString(), "Clips deleted without watching them first.");
   if (cleanup.averageAgeDays !== null)
      add("age", "Kept for", plural(Math.round(cleanup.averageAgeDays), "day"), "How long a clip lasts before you delete it, on average.");
   if (sharing.bytesSaved > 0) add("shrunk", "Shrunk for sharing", formatSize(sharing.bytesSaved), `Saved across ${plural(sharing.shareables, "shareable")}.`);
   const { clipboard, drag } = sharing.copies;
   if (clipboard + drag >= 3)
      add("style", "Sharing style", drag > clipboard ? "Drag and drop" : "Clipboard", `${plural(drag, "drag")} and ${plural(clipboard, "copy", "copies")}.`);
   if (library.merged > 0) add("merged", "Extended clips", library.merged.toLocaleString(), "Clips that grew from more than one save.");
   if (app.windowSeconds >= 60) add("uptime", "Time in AcroClip", formatDuration(app.windowSeconds), `Across ${plural(app.launches, "launch", "launches")}.`);
   const setting = app.topSettings.map((entry) => ({ ...entry, name: names.setting(entry.key) })).find((entry) => entry.name);
   if (setting?.name && setting.changes > 1) add("tweak", "Most tweaked", setting.name, `Changed ${plural(setting.changes, "time")}.`);
   if (app.updates.length) add("updates", "Updates", app.updates.length.toLocaleString(), `From ${app.updates[0]!.from} to ${app.updates.at(-1)!.to}.`);
   if (library.oldest !== null) add("since", "Clipping since", monthFormat.format(library.oldest), "Your oldest clip in this collection.");
   return insights;
}

export function hourPeak(values: number[]): number | null {
   const peak = values.reduce((best, value, index) => (value > values[best]! ? index : best), 0);
   return values[peak] ? peak : null;
}
