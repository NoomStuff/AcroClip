import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { ApplicationArtwork, Clip } from "../shared/types";
import { safeFileStem } from "../shared/filename";
import { normalizeApplicationLabel } from "../shared/application-label";
import { readApplicationArtwork, storeApplicationArtwork } from "./application-icons";
import type { Metadata } from "./collection-metadata";
import { sameValue } from "./same-value";

const genericSources = new Set(["desktop", "unknown", "game", "clip"]);
const artworkLimit = 512;

/** Which application each clip came from, its icon, and the folder its clips are saved in. */
export class ClipApplications {
   icons: Record<string, string> = {};
   private artworkCache = new Map<string, string>();

   reset(): void {
      this.icons = {};
      this.artworkCache.clear();
   }

   /** Loads the icons of the applications the visible clips came from. */
   async load(root: string, metadata: Metadata, visibleIds: ReadonlySet<string>): Promise<void> {
      const reads = new Map<string, Promise<string | undefined>>();
      const owners: Array<[id: string, file: string]> = [];
      for (const stored of metadata.clips) {
         const application = stored.application;
         if (!application?.iconFile || !visibleIds.has(stored.id)) continue;
         const file = application.iconFile;
         if (!reads.has(file)) {
            if (reads.size >= artworkLimit) continue;
            const cached = this.artworkCache.get(file);
            reads.set(
               file,
               cached
                  ? Promise.resolve(cached)
                  : readApplicationArtwork(root, application).then((image) => {
                       if (image) {
                          if (this.artworkCache.size >= artworkLimit) this.artworkCache.delete(this.artworkCache.keys().next().value!);
                          this.artworkCache.set(file, image);
                       }
                       return image;
                    })
            );
         }
         owners.push([application.id, file]);
      }
      const images = new Map(await Promise.all([...reads].map(async ([file, read]) => [file, await read] as const)));
      const icons: Record<string, string> = {};
      for (const [id, file] of owners) {
         const image = images.get(file);
         if (image) icons[id] = image;
      }
      if (!sameValue(this.icons, icons)) this.icons = icons;
   }

   /**
    * Moves clips of an application's earlier identities to its current one, adopts clips saved under its name before it
    * was known, and stores its name and icon. Returns whether the metadata changed.
    */
   async enrich(
      root: () => string,
      metadata: Metadata,
      artworks: ApplicationArtwork[],
      updateClips: (update: (clips: Clip[]) => Clip[]) => void
   ): Promise<boolean> {
      const opened = root();
      let changed = false;
      for (const art of artworks) {
         const previous = new Set(art.previousIds ?? []);
         previous.delete(art.id);
         const moved = new Set<string>();
         for (const clip of metadata.clips)
            if (clip.application && previous.has(clip.application.id)) {
               const icon = this.icons[clip.application.id];
               if (!this.icons[art.id] && icon) this.icons = { ...this.icons, [art.id]: icon };
               clip.application = { ...clip.application, id: art.id };
               moved.add(clip.id);
            }
         const folders = metadata.applicationFolders;
         const folder = folders && !folders[art.id] ? [...previous].map((id) => folders[id]).find((value) => value !== undefined) : undefined;
         if (folder) metadata.applicationFolders = { ...folders, [art.id]: folder };
         const adopted = new Set<string>();
         const name = art.name;
         const label = name ? normalizeApplicationLabel(name) : "";
         if (name && label && !genericSources.has(label.toLowerCase())) {
            const known = metadata.clips.find((clip) => clip.application?.id === art.id && clip.application.iconFile)?.application;
            for (const clip of metadata.clips)
               if (!clip.application && normalizeApplicationLabel(clip.source).toLowerCase() === label.toLowerCase()) {
                  clip.application = { id: art.id, name, ...(known?.iconFile ? { iconFile: known.iconFile } : {}) };
                  clip.source = name;
                  adopted.add(clip.id);
               }
         }
         if (moved.size || adopted.size || folder) {
            updateClips((clips) =>
               clips.map((entry) =>
                  adopted.has(entry.id) && name
                     ? { ...entry, applicationId: art.id, source: name }
                     : moved.has(entry.id)
                       ? { ...entry, applicationId: art.id }
                       : entry
               )
            );
            changed = true;
         }
         const clips = metadata.clips.filter((clip) => clip.application?.id === art.id);
         if (!clips.length || (clips.every((clip) => !name || clip.application?.name === name) && (!art.icon || this.icons[art.id] === art.icon))) continue;
         const saved = await storeApplicationArtwork(opened, art);
         if (root() !== opened) return false;
         if (!saved) continue;
         for (const clip of clips) clip.application = { ...clip.application, ...saved };
         if (name) updateClips((visible) => visible.map((clip) => (clip.applicationId === art.id ? { ...clip, source: name } : clip)));
         if (saved.iconFile) this.icons = { ...this.icons, [art.id]: art.icon };
         changed = true;
      }
      return changed;
   }
}

/** The folder clips of an application are saved in: the one it was last grouped in while it exists, or its name. */
export function applicationFolder(root: string, metadata: Metadata, applicationId: string | undefined, name: string): string {
   const remembered = applicationId ? metadata.applicationFolders?.[applicationId] : undefined;
   if (remembered && root && existsSync(join(root, remembered))) return remembered;
   return safeFileStem(name);
}

/** Remembers the top-level folder a grouped recording went to, unless the application's remembered folder still exists. */
export function rememberApplicationFolder(root: string, metadata: Metadata, applicationId: string, path: string): void {
   const folder = relative(root, dirname(path));
   if (!folder || folder.startsWith("..") || isAbsolute(folder) || folder.includes(sep)) return;
   const remembered = metadata.applicationFolders?.[applicationId];
   if (remembered === folder || (remembered && existsSync(join(root, remembered)))) return;
   const entries = Object.entries(metadata.applicationFolders ?? {}).filter(([id]) => id !== applicationId);
   metadata.applicationFolders = Object.fromEntries([...entries.slice(-499), [applicationId, folder]]);
}
