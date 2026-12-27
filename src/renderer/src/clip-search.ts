import { capturedApplicationName } from "../../shared/application-label";
import { memoize } from "../../shared/memoize";
import type { Category, Clip } from "../../shared/types";
import { dateFormat, startOfDay } from "./format";
import { clipFolder, parentFolder, storedSize } from "./library-index";
import { parseDate } from "./search-dates";

const fold = (text: string): string => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
const foldName = memoize(fold);

interface Entry {
   text: string;
   tags: string[];
   app: string;
   folder: string;
}
interface SearchText {
   tags: string[];
   locale: string | undefined;
   of: (clip: Clip) => Entry;
}

/** What each clip can be found by, read once per clip. Plain words look at names, notes, applications, folders, tags and the written-out date. */
export function searchText(categories: readonly Pick<Category, "id" | "name">[], locale?: string): SearchText {
   const tagNames = new Map(categories.map((category) => [category.id, category.name]));
   const format = dateFormat(locale, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
   const dayText = memoize((day: number) => format.format(day));
   const read = new WeakMap<Clip, Entry>();
   return {
      tags: [...tagNames.values()],
      locale,
      of: (clip) => {
         let entry = read.get(clip);
         if (!entry) {
            const tags = clip.categories.flatMap((id) => tagNames.get(id) ?? []);
            const folder = clipFolder(clip);
            entry = {
               text: fold([clip.name, clip.notes ?? "", clip.source, folder, ...tags, dayText(startOfDay(clip.createdAt))].join("\n")),
               tags: tags.map(foldName),
               app: foldName(capturedApplicationName(clip.source) ?? ""),
               folder: foldName(folder),
            };
            read.set(clip, entry);
         }
         return entry;
      },
   };
}

const count = <K>(map: Map<K, number>, key: K, by = 1) => map.set(key, (map.get(key) ?? 0) + by);
const byUse = (map: Map<string, number>) => [...map].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name]) => name);
/** Counts a value for each folder it's in, up to the top one. */
function countFolders(leaves: ReadonlyMap<string, number>): Map<string, number> {
   const result = new Map<string, number>();
   for (const [folder, uses] of leaves) for (let path = folder; path; path = parentFolder(path)) count(result, path, uses);
   return result;
}

export class SearchIndex {
   readonly clips: readonly Clip[];
   readonly text: SearchText;
   readonly now: Date;
   constructor(clips: readonly Clip[], text: SearchText, now: Date) {
      this.clips = clips;
      this.text = text;
      this.now = now;
   }
   private usedApps: string[] | undefined;
   /** Most used first, like the folders. */
   get apps(): string[] {
      if (!this.usedApps) {
         const sources = new Map<string, number>();
         for (const clip of this.clips) count(sources, clip.source);
         const apps = new Map<string, number>();
         for (const [source, uses] of sources) {
            const app = capturedApplicationName(source);
            if (app) count(apps, app, uses);
         }
         this.usedApps = byUse(apps);
      }
      return this.usedApps;
   }
   private usedFolders: string[] | undefined;
   get folders(): string[] {
      if (!this.usedFolders) {
         const leaves = new Map<string, number>();
         for (const clip of this.clips) count(leaves, clipFolder(clip));
         this.usedFolders = byUse(countFolders(leaves));
      }
      return this.usedFolders;
   }
   private usedMonths: string[] | undefined;
   /** Newest first, as `december` or `december-2025`. */
   get months(): string[] {
      if (!this.usedMonths) {
         const month = dateFormat("en", { month: "long" });
         const days = new Set(this.clips.map((clip) => startOfDay(clip.createdAt)));
         this.usedMonths = [
            ...new Set(
               [...days]
                  .sort((a, b) => b - a)
                  .map((day) => {
                     const date = new Date(day);
                     return new Date(date.getFullYear(), date.getMonth(), 1).getTime();
                  })
            ),
         ].map((start) => {
            const year = new Date(start).getFullYear();
            return `${month.format(start).toLowerCase()}${year === this.now.getFullYear() ? "" : `-${year}`}`;
         });
      }
      return this.usedMonths;
   }
}

const searchKeys = ["tag", "app", "folder", "date", "after", "before", "is", "duration", "size"] as const;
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
   unreadable: (clip) => clip.availability === "unreadable",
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
         const exact = index.text.tags.some((tag) => foldName(tag) === value);
         return (_, entry) => entry.tags.some((tag) => (exact ? tag === value : tag.includes(value)));
      }
      case "app": {
         const exact = index.apps.some((app) => foldName(app) === value);
         return (_, entry) => (exact ? entry.app === value : entry.app.includes(value));
      }
      case "folder": {
         const exact = index.folders.some((folder) => foldName(folder) === value);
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
         const range = parseDate(value, index.now, index.text.locale);
         if (!range) return null;
         const [from, to] = range;
         if (key === "after") return (clip) => clip.createdAt >= from;
         if (key === "before") return (clip) => clip.createdAt < from;
         return (clip) => clip.createdAt >= from && clip.createdAt < to;
      }
   }
}

interface SearchTerm {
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
      tests.push(known.length === 1 && !negated ? known[0]! : (clip, entry) => known.some((test) => test(clip, entry)) !== negated);
   }
   return {
      active: tests.length > 0,
      terms,
      words,
      matches: (clip) => {
         const entry = index.text.of(clip);
         return tests.every((test) => test(clip, entry));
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
interface Suggestions {
   /** The part of the query a pick replaces. */
   start: number;
   end: number;
   items: Suggestion[];
}

const limits = { duration: ["<15s", ">30s", ">1m"], size: ["<10mb", ">50mb", ">100mb"] };
function valuesOf(key: SearchKey, index: SearchIndex): string[] {
   if (key === "tag") return index.text.tags;
   if (key === "app") return index.apps;
   if (key === "folder") return index.folders;
   if (key === "is") return Object.keys(states);
   if (key === "duration" || key === "size") return limits[key];
   return ["today", "yesterday", "7d", ...index.months];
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
   const text = foldName(name);
   return text.startsWith(typed) || text.split(/[\s/_-]+/).some((word) => word.startsWith(typed));
};

/** How many of these clips each value of a filter finds. Names are counted in one pass, the first time one is asked for. */
function valueCounts(key: SearchKey, clips: readonly Clip[], index: SearchIndex): (value: string) => number {
   const { text } = index;
   const matching = (test: (clip: Clip) => boolean) => clips.reduce((found, clip) => found + Number(test(clip)), 0);
   if (key !== "tag" && key !== "app" && key !== "folder")
      return (value) => {
         const test = readValue(key, value, index);
         return test ? matching((clip) => test(clip, text.of(clip))) : 0;
      };
   let names: Map<string, number> | undefined;
   const countNames = () => {
      const uses = new Map<string, number>();
      for (const clip of clips) {
         const entry = text.of(clip);
         if (key === "tag") for (const tag of new Set(entry.tags)) count(uses, tag);
         else count(uses, entry[key]);
      }
      return key === "folder" ? countFolders(uses) : uses;
   };
   // A quote can't be typed inside a value, so such a name only finds what the search makes of it.
   return (value) =>
      value.includes('"') || value !== value.trim()
         ? matching(parseSearch(`${key}:${quoteValue(value)}`, index).matches)
         : ((names ??= countNames()).get(foldName(value)) ?? 0);
}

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
   const counts = memoize((key: SearchKey) => valueCounts(key, pool, index));
   const useful = (items: Suggestion[], most: number): Suggestion[] => {
      const found: Suggestion[] = [];
      for (const item of items) {
         if (found.length >= most) break;
         const uses = counts(item.key)(item.value!);
         if (uses) found.push({ ...item, count: uses });
      }
      return found;
   };
   const values = (key: SearchKey, fits: (name: string) => boolean = () => true): Suggestion[] =>
      valuesOf(key, index)
         .filter(fits)
         .map((value) => ({ key, value }));
   if (typedKey)
      return {
         start,
         end,
         items: useful(
            values(typedKey, (name) => !typed || (wordStarts(name, typed) && foldName(name) !== typed)),
            typedKey === "is" ? Infinity : limit
         ),
      };
   const filters = searchKeys
      .filter((key) => (typed ? key.startsWith(typed) : key !== "after" && key !== "before"))
      .flatMap((key): Suggestion[] => {
         const example =
            examples[key] ??
            useful(values(key), key === "is" ? 4 : 1)
               .map((item) => item.value)
               .join(", ");
         return example ? [{ key, example }] : [];
      });
   if (!typed) return { start, end, items: filters };
   const named = (["tag", "app", "folder", "is", "date"] as const).flatMap((key) =>
      values(key, (name) => wordStarts(name, typed) && !(key === "folder" && index.apps.includes(name)))
   );
   return { start, end, items: [...useful(named, limit), ...filters].slice(0, limit) };
}

/** Puts a pick in the query. A finished term gets a space after it, so typing goes straight on. */
export function applySuggestion(query: string, { start, end }: Suggestions, item: Suggestion): { query: string; caret: number } {
   const inFilter = query[start - 1] === ":" || query[start - 1] === ",";
   const text = item.value === undefined ? `${item.key}:` : `${inFilter ? "" : `${item.key}:`}${quoteValue(item.value)} `;
   const after = query.slice(end).trimStart();
   return { query: query.slice(0, start) + text + after, caret: start + text.length };
}
