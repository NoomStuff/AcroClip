import { sessionGap } from "../../shared/clip-session";
import { memoize } from "../../shared/memoize";
import type { Clip } from "../../shared/types";
import { dateFormat, startOfDay } from "./format";
import { clipFolder } from "./library-index";
import type { LibrarySort } from "./library-index";

export type LibraryGrouping = "none" | "date" | "session" | "application" | "folder" | "tag" | "watched" | "shareable";
export const libraryGroupings: readonly LibraryGrouping[] = ["none", "date", "session", "application", "folder", "tag", "watched", "shareable"];
export interface ClipGroup {
   key: string;
   label: string;
   clips: Clip[];
}

interface Period {
   key: string;
   label: string;
   start: number;
}

export function dateBucket(createdAt: number, now: Date, locale?: string): Period {
   const today = startOfDay(now.getTime());
   const day = Math.min(startOfDay(createdAt), today);
   const daysAgo = Math.round((today - day) / 86_400_000);
   const date = new Date(day);
   const dayKey = `day:${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
   if (daysAgo === 0) return { key: dayKey, label: "Today", start: day };
   if (daysAgo === 1) return { key: dayKey, label: "Yesterday", start: day };
   if (daysAgo < 7) return { key: dayKey, label: dateFormat(locale, { weekday: "long" }).format(date), start: day };
   const month = new Date(date.getFullYear(), date.getMonth(), 1);
   const monthsAgo = (now.getFullYear() - month.getFullYear()) * 12 + now.getMonth() - month.getMonth();
   const options: Intl.DateTimeFormatOptions = month.getFullYear() === now.getFullYear() ? { month: "long" } : { month: "long", year: "numeric" };
   return {
      key: `month:${month.getFullYear()}-${month.getMonth() + 1}`,
      label: monthsAgo === 0 ? "Earlier this month" : monthsAgo === 1 ? "Last month" : dateFormat(locale, options).format(month),
      start: month.getTime(),
   };
}

/** The names a session can have, shortest first. After midnight still counts as the night of the day before. */
function sessionNames(start: number, now: Date, locale?: string): { day: string; names: string[] } {
   const time = dateFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(start);
   const date = new Date(start);
   const hour = date.getHours();
   const night = hour < 5;
   const evening = new Date(start);
   if (night) evening.setDate(evening.getDate() - 1);
   const { key, label: day } = dateBucket(evening.getTime(), now, locale);
   if (!key.startsWith("day:")) {
      const name = dateFormat(locale, { day: "numeric", month: "short" }).format(date);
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

/** Clips within the session gap of each other belong to one session, also past midnight. Sessions from before last month are grouped by month. */
export function clipSessions(clips: readonly Clip[], now: Date, locale?: string): Map<string, Period> {
   const sessions: Clip[][] = [];
   for (const clip of [...clips].sort((a, b) => a.createdAt - b.createdAt)) {
      const current = sessions.at(-1);
      if (current && clip.createdAt - current.at(-1)!.createdAt <= sessionGap) current.push(clip);
      else sessions.push([clip]);
   }
   const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime();
   const starts = sessions.map((session) => session[0]!.createdAt);
   const labels = sessionLabels(
      starts.filter((start) => start >= lastMonth),
      now,
      locale
   );
   const result = new Map<string, Period>();
   sessions.forEach((session, index) => {
      const start = starts[index]!;
      const label = labels.get(start);
      const period = label === undefined ? dateBucket(start, now, locale) : { key: `session:${start}`, label, start };
      for (const clip of session) result.set(clip.id, period);
   });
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
   const groups = new Map<string, ClipGroup & { rank: number }>();
   const open = (key: string, label: string, rank: number) => {
      let group = groups.get(key);
      if (!group) groups.set(key, (group = { key, label, rank, clips: [] }));
      return group;
   };
   const oldestFirst = sort.field === "date" && sort.reversed;
   const openPeriod = ({ key, label, start }: Period) => open(key, label, oldestFirst ? start : -start);
   const groupOf = (): ((clip: Clip) => ReturnType<typeof open>) => {
      switch (grouping) {
         case "date": {
            const onDay = memoize((day: number) => openPeriod(dateBucket(day, options.now, options.locale)));
            return (clip) => onDay(startOfDay(clip.createdAt));
         }
         case "session": {
            const sessions = clipSessions(clips, options.now, options.locale);
            const inSession = memoize(openPeriod);
            return (clip) => inSession(sessions.get(clip.id)!);
         }
         case "watched":
            return (clip) => (clip.watched ? open("watched", "Watched", 1) : open("new", "New", 0));
         case "shareable":
            return (clip) => (clip.shareables.length ? open("shareable", "Has shareable", 0) : open("no-shareable", "No shareable", 1));
         case "application":
            return (clip) => {
               const { key, label } = options.application(clip);
               const group = open(key, label, -clip.createdAt);
               group.rank = Math.min(group.rank, -clip.createdAt);
               return group;
            };
         case "folder": {
            const inFolder = memoize((folder: string) => open(`folder:${folder}`, folder ? folder.split("/").join(" / ") : "Collection", folder ? 1 : 0));
            return (clip) => inFolder(clipFolder(clip));
         }
         case "tag": {
            const tags = options.tags ?? [];
            const ranks = new Map(tags.map((tag, index) => [tag.id, index]));
            const withTag = memoize((index: number) =>
               tags[index] ? open(`tag:${tags[index].id}`, tags[index].name, index) : open("tag:", "Untagged", index)
            );
            return (clip) => {
               let index = tags.length;
               for (const id of clip.categories) index = Math.min(index, ranks.get(id) ?? tags.length);
               return withTag(index);
            };
         }
      }
   };
   const find = groupOf();
   for (const clip of clips) find(clip).clips.push(clip);
   return [...groups.values()]
      .sort((a, b) => a.rank - b.rank || (grouping === "application" ? a.label.localeCompare(b.label) : grouping === "folder" ? a.key.localeCompare(b.key) : 0))
      .map(({ key, label, clips: members }) => ({ key: grouping === "application" ? `application:${key}` : key, label, clips: members }));
}
