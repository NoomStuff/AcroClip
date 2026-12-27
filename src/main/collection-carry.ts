import { readApplicationArtwork, storeApplicationArtwork } from "./application-icons";
import { coverAt } from "./clip-trims";
import type { Metadata, StoredClip } from "./collection-metadata";
import { inFolder, normal, safeRelative } from "./file-ops";

interface Collection {
   root: string;
   metadata: Metadata;
}

const place = (root: string, clip: StoredClip) => (safeRelative(clip.relativePath) ? normal(inFolder(root, clip.relativePath)) : "");

/** How many names two paths share, counted from the file up. */
function sharedEnd(a: string, b: string): number {
   const [first, second] = [a.split(/[\\/]/).reverse(), b.split(/[\\/]/).reverse()];
   const end = first.findIndex((name, index) => name !== second[index]);
   return end < 0 ? first.length : end;
}

/**
 * Pairs clips of two collections that hold the same video. The same file comes first, so a copy elsewhere can't take its
 * place. Copies are paired by how alike their paths end. A name alone never makes a pair.
 */
function sameClips(from: Collection, to: Collection & { shown: ReadonlySet<string> }): Array<[StoredClip, StoredClip]> {
   const sources = new Map<string, Array<{ clip: StoredClip; path: string }>>();
   for (const clip of from.metadata.clips) {
      const same = sources.get(clip.identity);
      const entry = { clip, path: place(from.root, clip) };
      if (same) same.push(entry);
      else sources.set(clip.identity, [entry]);
   }
   const candidates = to.metadata.clips
      .filter((clip) => to.shown.has(clip.id))
      .flatMap((clip) => {
         const path = place(to.root, clip);
         return (sources.get(clip.identity) ?? []).map((source) => ({
            source: source.clip,
            target: clip,
            likeness: source.path === path ? Infinity : sharedEnd(source.path, path),
         }));
      })
      .sort((a, b) => b.likeness - a.likeness);
   const paired = new Set<StoredClip>();
   const pairs: Array<[StoredClip, StoredClip]> = [];
   for (const { source, target } of candidates) {
      if (paired.has(source) || paired.has(target)) continue;
      paired.add(source).add(target);
      pairs.push([source, target]);
   }
   return pairs;
}

/** The tags of `metadata` that match `ids` of `from`, adding the ones it doesn't have. A tag renamed since it was copied is still the same tag. */
function matchingTags(from: Metadata, metadata: Metadata, ids: readonly string[]): string[] {
   const tags = ids.flatMap((id) => {
      const tag = from.categories.find((category) => category.id === id);
      if (!tag) return [];
      const known =
         metadata.categories.find((category) => category.id === id) ??
         metadata.categories.find((category) => category.name.toLowerCase() === tag.name.toLowerCase());
      if (!known) metadata.categories.push({ ...tag });
      return [known?.id ?? id];
   });
   return [...new Set(tags)];
}

/**
 * Fills in what `to` doesn't know about clips `from` has too. Nothing `to` already has changes, and `from` is only read.
 * `noticeable` counts the clips that got tags, notes or a picked thumbnail.
 */
export async function carryClips(from: Collection, to: Collection & { shown: ReadonlySet<string> }): Promise<{ changed: number; noticeable: number }> {
   const pairs = sameClips(from, to);
   const applications = new Map<string, NonNullable<StoredClip["application"]>>();
   for (const [{ application }] of pairs) {
      if (!application) continue;
      const known = applications.get(application.id);
      if (known && (known.iconFile || !application.iconFile)) continue;
      const { id, name, iconFile } = application;
      const named = { id, ...(name ? { name } : {}) };
      const icon = iconFile && (await readApplicationArtwork(from.root, { ...named, iconFile }));
      applications.set(id, (icon && (await storeApplicationArtwork(to.root, { ...named, icon }).catch(() => undefined))) || named);
   }
   let changed = 0;
   let noticeable = 0;
   for (const [source, target] of pairs) {
      const before = JSON.stringify(target);
      const missing = (field: NonNullable<StoredClip["emptied"]>[number]) => !target.emptied?.includes(field);
      const tags = !target.categories.length && missing("categories") ? matchingTags(from.metadata, to.metadata, source.categories) : [];
      const notes = target.notes === undefined && missing("notes") ? source.notes : undefined;
      const at = target.cover === undefined && missing("cover") ? coverAt(source) : undefined;
      if (tags.length) target.categories = tags;
      if (notes) target.notes = notes;
      if (at !== undefined) target.cover = { identity: target.identity, at };
      const application = source.application && applications.get(source.application.id);
      if (!target.application && (application || target.source === "Unknown"))
         Object.assign(target, { source: source.source, application: application && { ...application } });
      else if (application?.iconFile && target.application?.id === application.id) target.application.iconFile ??= application.iconFile;
      // A copied file can look newer than the recording, never older.
      target.createdAt = Math.min(target.createdAt, source.createdAt);
      target.recorder ??= source.recorder;
      target.capture ??= source.capture;
      target.mergedFrom ??= source.mergedFrom;
      target.viewedAt ??= source.viewedAt;
      target.watchedAt ??= source.watchedAt;
      target.editedAt ??= source.editedAt;
      target.sharedAt ??= source.sharedAt;
      if (JSON.stringify(target) !== before) changed++;
      if (tags.length || notes || at !== undefined) noticeable++;
   }
   return { changed, noticeable };
}
