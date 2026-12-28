import { rename, rm, stat, statfs } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, extname, join, resolve } from "node:path";
import type { Clip } from "../shared/types";
import { mergeClips } from "./clip-merge";
import type { MergeResult } from "./clip-merge";
import type { CollectionFiles } from "./collection-files";
import type { MetadataStore } from "./collection-metadata";
import { fileIdentity, flushFile, normal, withinRoot } from "./file-ops";
import { errorText } from "./error-message";

export type MergeOutcome = { merged: true; duration: number; size: number; previousKept: boolean } | { merged: false; reason: string };

interface MergeHost {
   files: CollectionFiles;
   store: MetadataStore;
   clips(): readonly Clip[];
   /** Never opened, edited or shared by the user, and without jobs they started. */
   untouched(id: string): boolean;
   busy(id: string): boolean;
   changeFiles<T>(action: () => Promise<T>): Promise<T>;
   /** Keeps the scan from treating a file being written as a clip, until the returned release runs. */
   claimOutput(path: string): () => void;
}

/** Why a clip can't be merged anymore, for the log. */
function touchedReason(store: MetadataStore, ids: string[]): string {
   for (const id of ids) {
      const stored = store.find(id);
      if (!stored) return "A clip is no longer in the collection";
      if (stored.viewedAt !== undefined) return "A clip was opened";
      if (stored.editedAt !== undefined) return "A clip was changed";
      if (stored.sharedAt !== undefined) return "A clip was shared";
      if (stored.shareables.some((share) => share.automatic !== true)) return "A clip has a shareable";
   }
   return "A clip is still exporting";
}

/**
 * Joins two consecutive recordings, or the parts of one save, into the newer clip and moves the older one to the trash.
 * Writes and verifies the merge before changing anything; if either clip changes meanwhile, keeps both.
 */
export async function mergeRecordings(
   host: MergeHost,
   olderId: string,
   newerId: string,
   trash: (path: string) => Promise<void>,
   signal?: AbortSignal
): Promise<MergeOutcome> {
   const { files, store } = host;
   const refuse = (reason: string): MergeOutcome => ({ merged: false, reason });
   if (!store.writable) return refuse("Collection info is damaged.");
   const usable = () => host.untouched(olderId) && host.untouched(newerId) && !host.busy(olderId) && !host.busy(newerId);
   if (!usable()) return refuse(touchedReason(store, [olderId, newerId]));
   const older = store.find(olderId);
   const newer = store.find(newerId);
   if (!older || !newer) return refuse("A clip is no longer in the collection.");
   const [olderPath, newerPath] = [await files.resolve(older), await files.resolve(newer)];
   if (!olderPath || !newerPath) return refuse("A clip moved or changed.");
   if (extname(olderPath).toLowerCase() !== extname(newerPath).toLowerCase()) return refuse("The clips use different file types.");
   const needed = BigInt((await stat(olderPath)).size + (await stat(newerPath)).size) + 256n * 1024n * 1024n;
   const space = await statfs(dirname(newerPath), { bigint: true })
      .then((value) => value.bavail * value.bsize)
      .catch(() => undefined);
   if (space !== undefined && space < needed) return refuse("Not enough free storage to merge.");
   const id = randomUUID();
   const temporary = join(dirname(newerPath), `.acroclip-merge-${id}${extname(newerPath)}`);
   const release = host.claimOutput(temporary);
   try {
      let result: MergeResult;
      try {
         await files.safeDirectory(join(files.root, ".acroclip"));
         result = await mergeClips(olderPath, newerPath, temporary, join(files.root, ".acroclip", `merge-${id}.ffconcat`), signal ? { signal } : {});
         if (result.kind === "merged") await flushFile(temporary);
      } catch (error) {
         return refuse(errorText(error));
      }
      const identity = result.kind === "merged" ? await fileIdentity(temporary) : undefined;
      // Antivirus, indexing or a player often holds a just-written file for a while.
      for (let attempt = 1; ; attempt++) {
         const outcome = await host
            .changeFiles(async (): Promise<MergeOutcome | { previousKept: boolean } | { busy: string }> => {
               const [olderNow, newerNow] = [await files.resolve(store.stored(olderId)), await files.resolve(store.stored(newerId))];
               if (!usable()) return refuse(`${touchedReason(store, [olderId, newerId])} during the merge`);
               if (!olderNow || !newerNow || normal(olderNow) !== normal(olderPath) || normal(newerNow) !== normal(newerPath))
                  return refuse("A clip moved or changed during the merge.");
               const stored = store.stored(newerId);
               if (identity) {
                  try {
                     await rename(temporary, newerPath);
                  } catch (error) {
                     const code = (error as NodeJS.ErrnoException).code ?? "";
                     if (["EPERM", "EBUSY", "EACCES"].includes(code)) return { busy: errorText(error) };
                     return refuse(`The newer clip couldn't be replaced: ${errorText(error)}`);
                  }
                  stored.identity = identity;
                  stored.preview = undefined;
                  stored.previewUnavailable = undefined;
               }
               const previous = store.stored(olderId);
               // Parts of one save are still one save.
               const saves = (previous.mergedFrom ?? 1) + (stored.mergedFrom ?? 1) - (result.resized ? 1 : 0);
               if (saves > 1) stored.mergedFrom = saves;
               // Never fall back to deleting: a clip that can't go to the trash stays where it is.
               const trashable = [olderPath];
               for (const share of previous.shareables) {
                  const path = await files.resolve(share).catch(() => undefined);
                  if (path && withinRoot(files.root, path)) trashable.push(path);
               }
               const trashed = new Set<string>();
               for (const file of trashable) {
                  try {
                     await trash(file);
                     trashed.add(normal(resolve(file)));
                  } catch {
                     if (file === olderPath) break;
                  }
               }
               previous.shareables = previous.shareables.filter((share) => !trashed.has(normal(resolve(files.root, share.relativePath))));
               const previousKept = !trashed.has(normal(resolve(olderPath)));
               if (!previousKept && !previous.shareables.length) store.data.clips = store.data.clips.filter((clip) => clip.id !== olderId);
               return { previousKept };
            })
            .catch((error: unknown): MergeOutcome | { previousKept: boolean } => {
               // The replace is the step that commits. A failure after it, like a metadata write, still merged.
               if (identity && store.data.clips.some((clip) => clip.id === newerId && clip.identity === identity)) return { previousKept: true };
               return refuse(errorText(error));
            });
         if ("busy" in outcome) {
            if (attempt >= 20) return refuse(`The newer clip is in use: ${outcome.busy}`);
            await new Promise((resolve) => setTimeout(resolve, 1000));
            continue;
         }
         if ("merged" in outcome) return outcome;
         const clip = host.clips().find((entry) => entry.id === newerId);
         return { merged: true, duration: clip?.duration || result.duration, size: clip?.size ?? 0, previousKept: outcome.previousKept };
      }
   } finally {
      release();
      await rm(temporary, { force: true }).catch(() => undefined);
   }
}
