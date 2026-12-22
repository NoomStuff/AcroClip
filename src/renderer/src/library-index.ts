import { capturedApplicationName } from "../../shared/application-label";
import type { Clip } from "../../shared/types";
import type { ClipSearch } from "./clip-search";
export type LibrarySectionId = "tags" | "applications" | "folders";
export function orderLibrarySections(populated: Record<LibrarySectionId, boolean>, order: readonly string[]) {
   const sections = [
      { id: "tags", label: "Tags", empty: !populated.tags },
      { id: "applications", label: "Applications", empty: !populated.applications },
      { id: "folders", label: "Folders", empty: !populated.folders },
   ] satisfies Array<{ id: LibrarySectionId; label: string; empty: boolean }>;
   const position = (id: string) => (order.indexOf(id) < 0 ? sections.length : order.indexOf(id));
   sections.sort((a, b) => position(a.id) - position(b.id));
   return sections;
}
export function applicationKeys(clips: readonly Clip[]): Map<string, string> {
   const labels = new Map<string, string>();
   const known = new Map<string, string>();
   for (const clip of clips) {
      let label = labels.get(clip.source);
      if (label === undefined) {
         label = capturedApplicationName(clip.source)?.toLowerCase() ?? "";
         labels.set(clip.source, label);
      }
      if (clip.applicationId && label) known.set(label, clip.applicationId);
   }
   const keys = new Map<string, string>();
   for (const clip of clips) {
      const label = labels.get(clip.source)!;
      if (label) keys.set(clip.id, clip.applicationId ?? known.get(label) ?? `label:${label}`);
   }
   return keys;
}

export function summarizeClips(clips: readonly Clip[]): { size: number; categories: Map<string, number> } {
   let size = 0;
   const categories = new Map<string, number>();
   for (const clip of clips) {
      size += clip.size;
      for (const id of new Set(clip.categories)) categories.set(id, (categories.get(id) ?? 0) + 1);
   }
   return { size, categories };
}

export function groupFolders(paths: readonly string[]): Map<string, string[]> {
   const result = new Map<string, string[]>();
   for (const path of paths) {
      const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
      const siblings = result.get(parent);
      if (siblings) siblings.push(path);
      else result.set(parent, [path]);
   }
   return result;
}

interface VisibleFolderRow {
   id: string;
   level: number;
   hasChildren: boolean;
   open: boolean;
   position: number;
   siblings: number;
}
export function visibleFolderRows(children: ReadonlyMap<string, readonly string[]>, expanded: ReadonlySet<string>): VisibleFolderRow[] {
   const rows: VisibleFolderRow[] = [];
   const visit = (parent: string, level: number) => {
      const siblings = children.get(parent) ?? [];
      siblings.forEach((id, index) => {
         const hasChildren = children.has(id);
         const open = expanded.has(id);
         rows.push({ id, level, hasChildren, open, position: index + 1, siblings: siblings.length });
         if (hasChildren && open) visit(id, level + 1);
      });
   };
   visit("", 1);
   return rows;
}

export type LibrarySortField = "date" | "name" | "size" | "length";
export interface LibrarySort {
   field: LibrarySortField;
   reversed: boolean;
}
export const defaultLibrarySort: LibrarySort = { field: "date", reversed: false };
function compareClips(sort: LibrarySort): (a: Clip, b: Clip) => number {
   return (a, b) => {
      const natural =
         sort.field === "name"
            ? a.name.localeCompare(b.name)
            : sort.field === "size"
              ? b.size - a.size
              : sort.field === "length"
                ? b.duration - a.duration
                : b.createdAt - a.createdAt;
      return (sort.reversed ? -natural : natural) || b.createdAt - a.createdAt || a.relativePath.localeCompare(b.relativePath);
   };
}
export const sortClips = (clips: readonly Clip[], sort: LibrarySort): Clip[] => [...clips].sort(compareClips(sort));
interface FolderSummary {
   newest: number;
   oldest: number;
   size: number;
   duration: number;
   matchingSize: number;
   count: number;
   matchingCount: number;
}
export const storedSize = (clip: Clip): number => (clip.originalMissing ? (clip.shareables.at(-1)?.size ?? clip.size) : clip.size);
/** Folders are found by name, and only by a search made of plain words. */
function findsFolder(search: ClipSearch, path: string): boolean {
   const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
   return search.words.length > 0 && search.words.length === search.terms.length && search.words.every((word) => name.includes(word));
}
export function parentFolder(path: string): string {
   const end = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
   return end < 0 ? "" : path.slice(0, end).replaceAll("\\", "/");
}
const folders = new WeakMap<Clip, string>();
/** The folder a clip is in, with forward slashes. */
export function clipFolder(clip: Clip): string {
   let folder = folders.get(clip);
   if (folder === undefined) folders.set(clip, (folder = parentFolder(clip.relativePath)));
   return folder;
}

/** What each folder holds, with everything below it. `found` are the clips that match the search. */
export function summarizeFolders(clips: readonly Clip[], found: readonly Clip[] = clips): Map<string, FolderSummary> {
   const own = new Map<string, FolderSummary>();
   const ownFor = (clip: Clip) => {
      const folder = clipFolder(clip);
      let summary = own.get(folder);
      if (!summary) own.set(folder, (summary = { newest: -Infinity, oldest: Infinity, size: 0, duration: 0, count: 0, matchingCount: 0, matchingSize: 0 }));
      return summary;
   };
   for (const clip of clips) {
      const summary = ownFor(clip);
      if (clip.createdAt > summary.newest) summary.newest = clip.createdAt;
      if (clip.createdAt < summary.oldest) summary.oldest = clip.createdAt;
      summary.size += clip.size;
      summary.duration += clip.duration;
      summary.count++;
   }
   for (const clip of found) {
      const summary = ownFor(clip);
      summary.matchingCount++;
      summary.matchingSize += storedSize(clip);
   }
   const result = new Map<string, FolderSummary>();
   for (const [folder, summary] of own) {
      for (let path = folder; ; path = parentFolder(path)) {
         const total = result.get(path);
         if (!total) result.set(path, { ...summary });
         else {
            total.newest = Math.max(total.newest, summary.newest);
            total.oldest = Math.min(total.oldest, summary.oldest);
            for (const key of ["size", "duration", "count", "matchingCount", "matchingSize"] as const) total[key] += summary[key];
         }
         if (!path) break;
      }
   }
   return result;
}

export function selectChildFolders(
   paths: readonly string[],
   search: ClipSearch | null,
   summaries: ReadonlyMap<string, FolderSummary>,
   sort: LibrarySort
): string[] {
   return paths
      .filter((path) => !search || findsFolder(search, path) || summaries.get(path)?.matchingCount)
      .sort((a, b) => {
         const first = summaries.get(a),
            second = summaries.get(b);
         const natural =
            sort.field === "name"
               ? a.localeCompare(b)
               : sort.field === "size"
                 ? (second?.size ?? 0) - (first?.size ?? 0)
                 : sort.field === "length"
                   ? (second?.duration ?? 0) - (first?.duration ?? 0)
                   : sort.reversed
                     ? (second?.oldest ?? 0) - (first?.oldest ?? 0)
                     : (second?.newest ?? 0) - (first?.newest ?? 0);
         return (sort.reversed ? -natural : natural) || a.localeCompare(b);
      });
}

export function selectLibraryClips(
   clips: readonly Clip[],
   filter: string,
   { folderPath, applications }: { folderPath: string | null; applications: ReadonlyMap<string, string> }
): readonly Clip[] {
   if (filter === "all") return clips;
   if (folderPath !== null) return clips.filter((clip) => clipFolder(clip) === folderPath);
   const value = filter.slice(filter.indexOf(":") + 1);
   return clips.filter((clip) => (filter.startsWith("category:") ? clip.categories.includes(value) : applications.get(clip.id) === value));
}

/** Which pages of the library have something to show for a search. */
export function searchHits(found: readonly Clip[], search: ClipSearch, applications: ReadonlyMap<string, string>, allFolders: readonly string[]): Set<string> {
   const hits = new Set<string>(found.length ? ["all"] : []);
   const seen = { categories: new Set<string>(), applications: new Set<string>(), folders: new Set<string>() };
   for (const clip of found) {
      for (const category of clip.categories) seen.categories.add(category);
      const application = applications.get(clip.id);
      if (application) seen.applications.add(application);
      seen.folders.add(clipFolder(clip));
   }
   for (const category of seen.categories) hits.add(`category:${category}`);
   for (const application of seen.applications) hits.add(`source:${application}`);
   for (const own of seen.folders) for (let folder = own; folder; folder = parentFolder(folder)) hits.add(`folder:${folder}`);
   for (const folder of allFolders) if (findsFolder(search, folder)) hits.add(`folder:${folder}`);
   return hits;
}
