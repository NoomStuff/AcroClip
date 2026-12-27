import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StatsLog } from "../src/main/stats";
import { parseSearch, SearchIndex, searchText, suggest } from "../src/renderer/src/clip-search";
import { groupClips, libraryGroupings } from "../src/renderer/src/library-groups";
import { searchHits, selectLibraryClips, sortClips, summarizeFolders } from "../src/renderer/src/library-index";
import { statsFileName, watchedBuckets } from "../src/shared/stats";
import type { StatsEvent } from "../src/shared/stats-log";
import { applicationKeys } from "../src/shared/application-label";
import { summarizeStats } from "../src/shared/stats-summary";
import type { Clip } from "../src/shared/types";
import { measure, report } from "./benchmark-support";

// Times the library page on 10,000 clips and the stats page on three years of history. Run it like benchmark-library.ts.
const root = await mkdtemp(join(tmpdir(), "acroclip-window-benchmark-"));
const now = new Date(2026, 11, 1, 20).getTime();
try {
   const categories = Array.from({ length: 12 }, (_, index) => ({ id: `tag-${index}`, name: `Tag ${index}` }));
   const clips = Array.from({ length: 10_000 }, (_, index): Clip => {
      const folder = `Game ${index % 40}`;
      const path = `${folder}\\Moment ${index}.mp4`;
      return {
         id: `clip-${index}`,
         path: `C:\\Clips\\${path}`,
         relativePath: path,
         name: `Moment ${index}`,
         source: folder,
         size: 50_000_000 + index,
         duration: 10 + (index % 60),
         width: 1920,
         height: 1080,
         createdAt: now - index * 7_000_000,
         thumbnail: "",
         playbackUrl: "",
         tracks: [],
         categories: index % 3 ? [] : [`tag-${index % 12}`, `tag-${(index + 5) % 12}`],
         shareables: [],
         watched: index % 2 === 0,
      };
   });
   const day = new Date(now);
   const text = searchText(categories);
   const search = (query: string, clips: readonly Clip[]) => {
      const index = new SearchIndex(clips, text, day);
      return clips.filter(parseSearch(query, index).matches);
   };
   search("moment", clips);
   const index = new SearchIndex(clips, text, day);
   const replaced = (at: number) => clips.map((clip, position) => (position === at ? { ...clip, name: `${clip.name}!` } : clip));
   await measure("search again after one clip changed", 7, (step) => {
      const next = replaced(step);
      const start = performance.now();
      search("moment", next);
      return performance.now() - start;
   });
   await measure("suggest filters while typing", 5, () => {
      for (const query of ["", "g", "ga", "dec", "tag:", "app:", "date:", "tag:t app:g"]) suggest(query, query.length, index);
   });
   const applications = applicationKeys(clips);
   const folders = Array.from({ length: 40 }, (_, index) => `Game ${index}`);
   const sorted = sortClips(clips, { field: "date", reversed: false });
   await measure("show search results for six keystrokes", 5, () => {
      for (const query of ["m", "mo", "mom", "mome", "momen", "moment 12"]) {
         const search = parseSearch(query, index);
         const found = sorted.filter(search.matches);
         searchHits(found, search, applications, folders);
         summarizeFolders(clips, found);
         selectLibraryClips(found, "all", { folderPath: null, applications });
      }
   });
   for (const field of ["date", "name"] as const) await measure(`sort the library by ${field}`, 5, () => sortClips(clips, { field, reversed: false }));
   await measure("group the library every way", 5, () => {
      for (const grouping of libraryGroupings)
         groupClips(
            clips,
            grouping,
            { field: "date", reversed: false },
            { now: day, application: (clip) => ({ key: applications.get(clip.id) ?? "other", label: clip.source }), tags: categories }
         );
   });

   // Three years of history.
   const statsRoot = join(root, "stats");
   const statsDirectory = join(statsRoot, ".acroclip", "stats");
   await mkdir(statsDirectory, { recursive: true });
   const months = new Map<string, string[]>();
   for (let entry = 0; entry < 60_000; entry++) {
      const at = now - (60_000 - entry) * 26 * 60_000;
      const clipId = clips[entry % clips.length]!.id;
      const event = [
         { type: "save", clipId, seconds: 30, outcome: "saved", application: `app-${entry % 40}`, source: `Game ${entry % 40}`, trigger: "shortcut" },
         { type: "capture", startedAt: at - 3_600_000, seconds: 3600, application: `app-${entry % 40}`, source: `Game ${entry % 40}` },
         { type: "view", clipId, seconds: 20, duration: 30, watched: Array(watchedBuckets).fill(1), completed: true },
         { type: "window", seconds: 600 },
         { type: "copy", clipId, file: "clip", method: "drag" },
      ][entry % 5]!;
      const name = statsFileName(at);
      months.set(name, [...(months.get(name) ?? []), JSON.stringify({ ...event, v: 1, at })]);
   }
   for (const [name, lines] of months) await writeFile(join(statsDirectory, name), `${lines.join("\n")}\n`);
   const stats = new StatsLog({ root: () => statsRoot, directory: () => Promise.resolve(statsDirectory), enabled: () => true });
   let events: StatsEvent[] = [];
   await measure("read the stats history the first time", 1, async () => (events = await stats.read(statsRoot)));
   assert.ok(events.length > 50_000);
   await measure("read the stats history again after one event", 5, async () => {
      stats.record({ type: "window", seconds: 5 });
      events = await stats.read(statsRoot);
   });
   await measure("summarize the stats history", 3, () => summarizeStats(events, clips, { now, assume: { auto: false } }));

   await report();
} finally {
   await rm(root, { recursive: true, force: true });
}
