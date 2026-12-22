import { capturedApplicationName } from "../../shared/application-label";
import type { Category, Clip } from "../../shared/types";
import { parentFolder, storedSize } from "./library-index";
import { parseDate } from "./search-dates";

const fold = (text: string): string => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

interface Entry {
   text: string;
   tags: string[];
   app: string;
   folder: string;
}
export interface SearchIndex {
   clips: readonly Clip[];
   entries: ReadonlyMap<string, Entry>;
   tags: string[];
   apps: string[];
   folders: string[];
   now: Date;
   locale: string | undefined;
}

/** What each clip can be found by. Plain words look at names, applications, folders, tags and the written-out date. */
export function indexClips(clips: readonly Clip[], categories: readonly Pick<Category, "id" | "name">[], now: Date, locale?: string): SearchIndex {
   const tagNames = new Map(categories.map((category) => [category.id, category.name]));
   const format = new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
   const days = new Map<number, string>();
   const dayText = (time: number) => {
      const day = new Date(time).setHours(0, 0, 0, 0);
      if (!days.has(day)) days.set(day, format.format(day));
      return days.get(day)!;
   };
   const used = { apps: new Map<string, number>(), folders: new Map<string, number>() };
   const count = (map: Map<string, number>, key: string) => key && map.set(key, (map.get(key) ?? 0) + 1);
   const entries = new Map(
      clips.map((clip) => {
         const tags = clip.categories.flatMap((id) => tagNames.get(id) ?? []);
         const app = capturedApplicationName(clip.source) ?? "";
         const folder = parentFolder(clip.relativePath);
         count(used.apps, app);
         for (let path = folder; path; path = parentFolder(path)) count(used.folders, path);
         const text = fold([clip.name, clip.source, folder, ...tags, dayText(clip.createdAt)].join("\n"));
         return [clip.id, { text, tags: tags.map(fold), app: fold(app), folder: fold(folder) }];
      })
   );
   const byUse = (map: Map<string, number>) => [...map].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name]) => name);
   return { clips, entries, tags: [...tagNames.values()], apps: byUse(used.apps), folders: byUse(used.folders), now, locale };
}

export const searchKeys = ["tag", "app", "folder", "date", "after", "before", "is", "duration", "size"] as const;
export type SearchKey = (typeof searchKeys)[number];
const aliases: Record<string, SearchKey> = { game: "app", application: "app", length: "duration", has: "is" };
const readKey = (word: string): SearchKey | undefined => searchKeys.find((key) => key === word) ?? (Object.hasOwn(aliases, word) ? aliases[word] : undefined);

type Test = (clip: Clip, entry: Entry) => boolean;

export const states: Record<string, Test> = {
   new: (clip) => !clip.watched,
   watched: (clip) => !!clip.watched,
   tagged: (_, entry) => entry.tags.length > 0,
   untagged: (_, entry) => !entry.tags.length,
   shared: (clip) => !!clip.shared,
   shareable: (clip) => clip.shareables.length > 0,
   trimmed: (clip) => !!clip.untrimmed,
   extended: (clip) => !!clip.mergedFrom,
   vertical: (clip) => clip.height > clip.width,
   silent: (clip) => !clip.availability && !clip.tracks.length,
   missing: (clip) => !!clip.originalMissing,
};

const units = {
   duration: { s: 1, m: 60, h: 3600 } as Record<string, number>,
   size: { kb: 1e3, mb: 1e6, gb: 1e9 } as Record<string, number>,
};
const measured = { duration: (clip: Clip) => clip.duration, size: storedSize };

function amount(text: string, key: "duration" | "size"): { value: number; unit: number } | null {
   const clock = key === "duration" ? /^(\d+):(\d{2})$/.exec(text) : null;
   if (clock) return { value: Number(clock[1]) * 60 + Number(clock[2]), unit: 1 };
   const [, number, name] = /^(\d+(?:\.\d+)?)([a-z]*)$/.exec(text) ?? [];
   const unit = units[key][name || (key === "duration" ? "s" : "mb")];
   return number && unit ? { value: Number(number) * unit, unit } : null;
}
/** `>30s`, `<=20mb`, `10s..30s`, or a plain `30s` for about that much. */
function readAmount(text: string, key: "duration" | "size"): Test | null {
   const measure = measured[key];
   const [low, high] = text.split("..").map((part) => amount(part, key));
   if (text.includes("..")) return low && high ? (clip) => measure(clip) >= low.value && measure(clip) <= high.value : null;
   const [, sign, rest] = /^([<>]=?)?(.*)$/.exec(text)!;
   const limit = amount(rest!, key);
   if (!limit) return null;
   if (sign === ">") return (clip) => measure(clip) > limit.value;
   if (sign === ">=") return (clip) => measure(clip) >= limit.value;
   if (sign === "<") return (clip) => measure(clip) < limit.value;
   if (sign === "<=") return (clip) => measure(clip) <= limit.value;
   return (clip) => Math.abs(measure(clip) - limit.value) <= limit.unit / 2;
}

function readValue(key: SearchKey, value: string, index: SearchIndex): Test | null {
   switch (key) {
      case "tag": {
         const exact = index.tags.some((tag) => fold(tag) === value);
         return (_, entry) => entry.tags.some((tag) => (exact ? tag === value : tag.includes(value)));
      }
      case "app": {
         const exact = index.apps.some((app) => fold(app) === value);
         return (_, entry) => (exact ? entry.app === value : entry.app.includes(value));
      }
      case "folder": {
         const exact = index.folders.some((folder) => fold(folder) === value);
         return (_, entry) => (exact ? entry.folder === value || entry.folder.startsWith(`${value}/`) : entry.folder.includes(value));
      }
      case "is": {
         const name = Object.keys(states).find((state) => state.startsWith(value));
         return name ? states[name]! : null;
      }
      case "duration":
      case "size":
         return readAmount(value, key);
      default: {
         const range = parseDate(value, index.now, index.locale);
         if (!range) return null;
         const [from, to] = range;
         if (key === "after") return (clip) => clip.createdAt >= from;
         if (key === "before") return (clip) => clip.createdAt < from;
         return (clip) => clip.createdAt >= from && clip.createdAt < to;
      }
   }
}

export interface SearchTerm {
   start: number;
   end: number;
   /** Where the value starts, after `-` and the filter's name. */
   valueStart: number;
   key: SearchKey | null;
   negated: boolean;
   /** The filter's value makes no sense, such as `date:banana`. It's left out of the search. */
   unreadable: boolean;
}
export interface ClipSearch {
   active: boolean;
   terms: SearchTerm[];
   /** Plain words, for matching things that aren't clips. */
   words: string[];
   matches: (clip: Clip) => boolean;
}

const unquote = (text: string) => text.replaceAll('"', "").trim();
const splitValues = (text: string): string[] => (text.match(/(?:"[^"]*"?|[^,"])+/g) ?? []).map(unquote).filter(Boolean);

/** Every term has to match. A filter takes several values split by commas, and any one of them is enough. */
export function parseSearch(query: string, index: SearchIndex): ClipSearch {
   const terms: SearchTerm[] = [];
   const tests: Test[] = [];
   const words: string[] = [];
   for (const { 0: raw, index: start } of query.matchAll(/(?:"[^"]*"?|[^\s"])+/g)) {
      const negated = raw.length > 1 && raw.startsWith("-");
      const body = negated ? raw.slice(1) : raw;
      const named = /^([a-z]+):/i.exec(body);
      const filter = named ? readKey(named[1]!.toLowerCase()) : undefined;
      const limit = /^[<>]=?\d+(?:\.\d+)?(s|m|h|kb|mb|gb)$/i.exec(body);
      const key = filter ?? (limit ? (limit[1]!.length === 1 ? "duration" : "size") : null);
      const valueStart = start + (negated ? 1 : 0) + (filter ? named![0].length : 0);
      const text = fold(query.slice(valueStart, start + raw.length));
      const values = key ? splitValues(text) : [unquote(text)].filter((word) => word && word !== "-");
      const read = values.map((value): Test | null => (key ? readValue(key, value, index) : (_, entry) => entry.text.includes(value)));
      const known = read.filter((test) => test !== null);
      terms.push({ start, end: start + raw.length, valueStart, key, negated, unreadable: known.length < read.length });
      if (!known.length) continue;
      if (!key && !negated) words.push(...values);
      tests.push((clip, entry) => known.some((test) => test(clip, entry)) !== negated);
   }
   return {
      active: tests.length > 0,
      terms,
      words,
      matches: (clip) => {
         const entry = index.entries.get(clip.id);
         return !!entry && tests.every((test) => test(clip, entry));
      },
   };
}

export interface Suggestion {
   key: SearchKey;
   /** Missing for the filter itself, before any value is picked. */
   value?: string;
   count?: number;
   example?: string;
}
export interface Suggestions {
   /** The part of the query a pick replaces. */
   start: number;
   end: number;
   items: Suggestion[];
}

const limits = { duration: ["<15s", ">30s", ">1m"], size: ["<10mb", ">50mb", ">100mb"] };
function valuesOf(key: SearchKey, index: SearchIndex): string[] {
   if (key === "tag") return index.tags;
   if (key === "app") return index.apps;
   if (key === "folder") return index.folders;
   if (key === "is") return Object.keys(states);
   if (key === "duration" || key === "size") return limits[key];
   const thisYear = index.now.getFullYear();
   const month = new Intl.DateTimeFormat("en", { month: "long" });
   const months = index.clips
      .map((clip) => new Date(clip.createdAt))
      .sort((a, b) => b.getTime() - a.getTime())
      .map((date) => `${month.format(date).toLowerCase()}${date.getFullYear() === thisYear ? "" : `-${date.getFullYear()}`}`);
   return ["today", "yesterday", "7d", ...new Set(months)];
}
const examples: Partial<Record<SearchKey, string>> = {
   date: "today, december, 2026-12-21",
   after: "7d",
   before: "2026",
   duration: "<30s, 1m..2m",
   size: ">50mb",
};

export const quoteValue = (value: string) => (/[\s,]/.test(value) ? `"${value}"` : value);
const wordStarts = (name: string, typed: string) => {
   const text = fold(name);
   return text.startsWith(typed) || text.split(/[\s/_-]+/).some((word) => word.startsWith(typed));
};

/** Completions for the term the caret is in. Values that would leave no clips are left out, and so are filters without any value left. */
export function suggest(query: string, caret: number, index: SearchIndex, limit = 7): Suggestions {
   const term = parseSearch(query, index).terms.find((item) => item.start < caret && item.end >= caret);
   const typedKey = term && query[term.valueStart - 1] === ":" ? term.key : null;
   const from = term ? term.valueStart : caret;
   const value = query.slice(from, caret);
   const segment = typedKey ? (/(?:"[^"]*"?|[^"])*,/.exec(value)?.[0].length ?? 0) : 0;
   const start = from + segment;
   const end = term?.end ?? caret;
   const typed = fold(unquote(value.slice(segment)));
   const rest = parseSearch(term ? `${query.slice(0, term.start)} ${query.slice(term.end)}` : query, index);
   const pool = rest.active ? index.clips.filter(rest.matches) : index.clips;
   const count = (item: Suggestion): Suggestion => {
      const found = parseSearch(`${item.key}:${quoteValue(item.value!)}`, index).matches;
      return { ...item, count: pool.filter(found).length };
   };
   const useful = (items: Suggestion[]) => items.map(count).filter((item) => item.count);
   if (typedKey)
      return {
         start,
         end,
         items: useful(
            valuesOf(typedKey, index)
               .filter((name) => !typed || (wordStarts(name, typed) && fold(name) !== typed))
               .map((name) => ({ key: typedKey, value: name }))
         ).slice(0, typedKey === "is" ? undefined : limit),
      };
   const filters = searchKeys
      .filter((key) => (typed ? key.startsWith(typed) : key !== "after" && key !== "before"))
      .flatMap((key): Suggestion[] => {
         const example =
            examples[key] ??
            useful(valuesOf(key, index).map((name) => ({ key, value: name })))
               .slice(0, key === "is" ? 4 : 1)
               .map((item) => item.value)
               .join(", ");
         return example ? [{ key, example }] : [];
      });
   if (!typed) return { start, end, items: filters };
   const values = (["tag", "app", "folder", "is", "date"] as const).flatMap((key) =>
      valuesOf(key, index)
         .filter((name) => wordStarts(name, typed) && !(key === "folder" && index.apps.includes(name)))
         .map((name): Suggestion => ({ key, value: name }))
   );
   return { start, end, items: [...useful(values), ...filters].slice(0, limit) };
}

/** Puts a pick in the query. A finished term gets a space after it, so typing goes straight on. */
export function applySuggestion(query: string, { start, end }: Suggestions, item: Suggestion): { query: string; caret: number } {
   const inFilter = query[start - 1] === ":" || query[start - 1] === ",";
   const text = item.value === undefined ? `${item.key}:` : `${inFilter ? "" : `${item.key}:`}${quoteValue(item.value)} `;
   const after = query.slice(end).trimStart();
   return { query: query.slice(0, start) + text + after, caret: start + text.length };
}
