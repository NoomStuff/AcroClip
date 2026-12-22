import { parentFolder } from "./library-index";
import type { Clip } from "../../shared/types";
import type { LibrarySort } from "./library-index";

export type LibraryGrouping = "none" | "date" | "session" | "application" | "folder" | "tag" | "watched" | "shareable";
export const libraryGroupings: readonly LibraryGrouping[] = ["none", "date", "session", "application", "folder", "tag", "watched", "shareable"];
export interface ClipGroup {
   key: string;
   label: string;
   clips: Clip[];
}

interface Bucket {
   key: string;
   label: string;
   rank: number;
}
const startOfDay = (time: number) => {
   const day = new Date(time);
   day.setHours(0, 0, 0, 0);
   return day.getTime();
};

export function dateBucket(createdAt: number, now: Date, locale?: string): Omit<Bucket, "rank"> & { start: number } {
   const today = startOfDay(now.getTime());
   const day = Math.min(startOfDay(createdAt), today);
   const daysAgo = Math.round((today - day) / 86_400_000);
   const date = new Date(day);
   const dayKey = `day:${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
   if (daysAgo === 0) return { key: dayKey, label: "Today", start: day };
   if (daysAgo === 1) return { key: dayKey, label: "Yesterday", start: day };
   if (daysAgo < 7) return { key: dayKey, label: new Intl.DateTimeFormat(locale, { weekday: "long" }).format(date), start: day };
   const month = new Date(date.getFullYear(), date.getMonth(), 1);
   const monthsAgo = (now.getFullYear() - month.getFullYear()) * 12 + now.getMonth() - month.getMonth();
   const options: Intl.DateTimeFormatOptions = month.getFullYear() === now.getFullYear() ? { month: "long" } : { month: "long", year: "numeric" };
   return {
      key: `month:${month.getFullYear()}-${month.getMonth() + 1}`,
      label: monthsAgo === 0 ? "Earlier this month" : monthsAgo === 1 ? "Last month" : new Intl.DateTimeFormat(locale, options).format(month),
      start: month.getTime(),
   };
}

const sessionGap = 3 * 3_600_000;

/** The names a session can have, shortest first. After midnight still counts as the night of the day before. */
function sessionNames(start: number, now: Date, locale?: string): { day: string; names: string[] } {
   const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(start);
   const date = new Date(start);
   const hour = date.getHours();
   const night = hour < 5;
   const evening = new Date(start);
   if (night) evening.setDate(evening.getDate() - 1);
   const { key, label: day } = dateBucket(evening.getTime(), now, locale);
   if (!key.startsWith("day:")) {
      const name = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(date);
      return { day: name, names: [name, `${name}, ${time}`] };
   }
   if (night) {
      const today = startOfDay(start) === startOfDay(now.getTime());
      const name = !today ? `${day} night` : now.getHours() < 5 ? "Tonight" : "Last night";
      return { day, names: [name, `${name}, ${time}`] };
   }
   const part = hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening";
   return { day, names: [day, day === "Today" ? `This ${part}` : `${day} ${part}`, `${day}, ${time}`] };
}
function sessionLabels(starts: readonly number[], now: Date, locale?: string): Map<number, string> {
   const sessions = starts.map((start) => ({ start, ...sessionNames(start, now, locale) }));
   const counts = new Map<string, number>();
   for (const { day, names } of sessions) for (const name of new Set([day, ...names])) counts.set(name, (counts.get(name) ?? 0) + 1);
   return new Map(sessions.map(({ start, names }) => [start, names.find((name) => counts.get(name) === 1) ?? names.at(-1)!]));
}

/** Clips saved within three hours of each other belong to one session, also past midnight. Sessions from before last month are grouped by month. */
export function clipSessions(clips: readonly Clip[], now: Date, locale?: string): Map<string, Omit<Bucket, "rank"> & { start: number }> {
   const sessions: Clip[][] = [];
   for (const clip of [...clips].sort((a, b) => a.createdAt - b.createdAt)) {
      const current = sessions.at(-1);
      if (current && clip.createdAt - current.at(-1)!.createdAt <= sessionGap) current.push(clip);
      else sessions.push([clip]);
   }
   const labels = sessionLabels(
      sessions.map((session) => session[0]!.createdAt),
      now,
      locale
   );
   const result = new Map<string, Omit<Bucket, "rank"> & { start: number }>();
   const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime();
   for (const session of sessions) {
      const start = session[0]!.createdAt;
      const group = start < lastMonth ? dateBucket(start, now, locale) : { key: `session:${start}`, label: labels.get(start)!, start };
      for (const clip of session) result.set(clip.id, group);
   }
   return result;
}

export function groupClips(
   clips: readonly Clip[],
   grouping: LibraryGrouping,
   sort: LibrarySort,
   options: {
      now: Date;
      application: (clip: Clip) => { key: string; label: string };
      tags?: readonly { id: string; name: string }[];
      locale?: string;
   }
): ClipGroup[] {
   if (grouping === "none") return [];
   const reversed = (field: LibrarySort["field"]) => sort.field === field && sort.reversed;
   const dates = new Map<number, Bucket>();
   const sessions = grouping === "session" ? clipSessions(clips, options.now, options.locale) : undefined;
   const tagRanks = new Map(grouping === "tag" ? options.tags?.map((tag, index) => [tag.id, index]) : []);
   const bucket = (clip: Clip): Bucket => {
      switch (grouping) {
         case "date": {
            const day = startOfDay(clip.createdAt);
            let bucket = dates.get(day);
            if (!bucket) {
               const { key, label, start } = dateBucket(day, options.now, options.locale);
               bucket = { key, label, rank: reversed("date") ? start : -start };
               dates.set(day, bucket);
            }
            return bucket;
         }
         case "session": {
            const { key, label, start } = sessions!.get(clip.id)!;
            return { key, label, rank: reversed("date") ? start : -start };
         }
         case "watched":
            return clip.watched ? { key: "watched", label: "Watched", rank: 1 } : { key: "new", label: "New", rank: 0 };
         case "shareable":
            return clip.shareables.length ? { key: "shareable", label: "Has shareable", rank: 0 } : { key: "no-shareable", label: "No shareable", rank: 1 };
         case "application": {
            const { key, label } = options.application(clip);
            return { key: `application:${key}`, label, rank: -clip.createdAt };
         }
         case "folder": {
            const folder = parentFolder(clip.relativePath);
            return { key: `folder:${folder}`, label: folder ? folder.split("/").join(" / ") : "Collection", rank: folder ? 1 : 0 };
         }
         case "tag": {
            const tags = options.tags ?? [];
            let index = tags.length;
            for (const id of clip.categories) index = Math.min(index, tagRanks.get(id) ?? tags.length);
            return index === tags.length
               ? { key: "tag:", label: "Untagged", rank: tags.length }
               : { key: `tag:${tags[index]!.id}`, label: tags[index]!.name, rank: index };
         }
      }
   };
   const groups = new Map<string, ClipGroup & { rank: number }>();
   for (const clip of clips) {
      const { key, label, rank } = bucket(clip);
      const group = groups.get(key);
      if (group) {
         group.clips.push(clip);
         if (grouping === "application") group.rank = Math.min(group.rank, rank);
      } else groups.set(key, { key, label, rank, clips: [clip] });
   }
   return [...groups.values()]
      .sort((a, b) => a.rank - b.rank || (grouping === "application" ? a.label.localeCompare(b.label) : grouping === "folder" ? a.key.localeCompare(b.key) : 0))
      .map(({ key, label, clips: members }) => ({ key, label, clips: members }));
}
