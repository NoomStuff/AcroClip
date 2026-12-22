import { dialog, shell } from "electron";
import { z } from "zod";
import type { Preferences } from "../../shared/types";
import { defaultTagColor } from "../../shared/palette";
import { shareableTargetAllowed } from "../../shared/shareable-target";
import type { StatsAction } from "../../shared/stats";
import { viewEventSchema } from "../../shared/stats-log";
import { categoryRequest, idSchema } from "../../shared/validation";
import type { CollectionService } from "../collection";
import type { StatsLog } from "../stats";
import type { IpcRouter } from "./router";
import type { MainWindow } from "../main-window";
import { libraryMessages } from "../library-messages";

export interface LibraryIpcOptions {
   collections: CollectionService;
   stats: Pick<StatsLog, "record">;
   preferences: () => Preferences;
   /** Throws while clip saves could land in a folder that moves. */
   assertFolderChangesAllowed: () => void;
   /** Parents confirmations, so they open over the app instead of behind it while its dialog waits. */
   window: MainWindow;
}

const folderPathSchema = z.string().max(4096);
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
const folderName = (path: string) => path.split(/[\\/]/).at(-1);

export function registerLibraryIpc(router: IpcRouter, { collections, stats, preferences, assertFolderChangesAllowed, window }: LibraryIpcOptions): void {
   const confirm = (options: Electron.MessageBoxOptions) => (window.current ? dialog.showMessageBox(window.current, options) : dialog.showMessageBox(options));
   const action = (name: StatsAction, clipId?: string) => stats.record({ type: "action", action: name, ...(clipId ? { clipId } : {}) });
   const tagsOf = (clipId: string) => new Set(collections.clips.find((clip) => clip.id === clipId)?.categories ?? []);
   const recordTags = (clipId: string, before: Set<string>) => {
      const after = tagsOf(clipId);
      if ([...after].some((id) => !before.has(id))) action("tag", clipId);
      if ([...before].some((id) => !after.has(id))) action("untag", clipId);
   };
   const inspect = async (path: unknown) => {
      assertFolderChangesAllowed();
      const selected = folderPathSchema.parse(path);
      const contents = await collections.inspectFolder(selected);
      const empty = !contents.clips && !contents.otherFiles && !contents.folders;
      return { selected, contents, empty };
   };

   const trash = async (clipId: string, shareableId?: string, selection?: "shareables") => {
      const before = collections.clips.find((item) => item.id === clipId);
      const deleted: string[] = [];
      try {
         for (const path of await collections.filesForDeletion(clipId, shareableId, selection)) {
            await shell.trashItem(path);
            deleted.push(path);
         }
      } finally {
         await collections.removeDeleted(clipId, deleted);
         if (before && deleted.length)
            stats.record({
               type: "delete",
               clipId,
               scope: shareableId ? "shareable" : selection === "shareables" ? "shareables" : "clip",
               clipCreatedAt: before.createdAt,
               duration: before.duration,
               watched: !!before.watched,
               ...(before.applicationId ? { application: before.applicationId } : {}),
            });
      }
   };

   router.handle("createShareable", (id, target) => {
      const clipId = idSchema.parse(id);
      const targetMB = target === undefined ? preferences().shareSizeMB : z.number().min(1).max(2000).parse(target);
      const clip = collections.clips.find((item) => item.id === clipId);
      if (!clip) throw new Error(libraryMessages.clipGone);
      if (!shareableTargetAllowed(clip.size, targetMB)) throw new Error("The clip is already smaller than that. Choose a smaller size.");
      return collections.createShareable(clipId, targetMB);
   });
   router.handle("cancelJob", (id) => collections.cancelJob(idSchema.parse(id)));
   router.handle("renameClip", async (id, name) => {
      const clipId = idSchema.parse(id);
      await collections.rename(clipId, z.string().trim().min(1).max(150).parse(name));
      action("rename", clipId);
   });
   router.handle("createFolder", async (parent, name) => {
      const created = await collections.createFolder(folderPathSchema.parse(parent), z.string().max(150).parse(name));
      action("folder-create");
      return created;
   });
   router.handle("renameFolder", async (path, name) => {
      const renamed = await collections.renameFolder(folderPathSchema.parse(path), z.string().max(150).parse(name));
      action("folder-rename");
      return renamed;
   });
   router.handle("moveFolder", async (path, destination) => {
      const { selected, contents, empty } = await inspect(path);
      const target = folderPathSchema.parse(destination);
      const result = empty
         ? { response: 1 }
         : await confirm({
              type: "question",
              message: `Move "${folderName(selected)}" to "${target || "Collection"}"?`,
              detail: `${plural(contents.clips, "clip", "clips")}, ${contents.otherFiles} other ${contents.otherFiles === 1 ? "file" : "files"}, ${plural(contents.folders, "subfolder", "subfolders")}. All contents will move.`,
              buttons: ["Cancel", "Move folder"],
              defaultId: 1,
              cancelId: 0,
           });
      if (result.response !== 1) return null;
      const moved = await collections.moveFolder(selected, target, contents.fingerprint);
      action("folder-move");
      return moved;
   });
   router.handle("moveClip", async (id, destination) => {
      const clipId = idSchema.parse(id);
      const moved = await collections.moveClip(clipId, folderPathSchema.parse(destination));
      if (moved) action("move", clipId);
      return moved;
   });
   router.handle("deleteFolder", async (path) => {
      const { selected, contents, empty } = await inspect(path);
      const result = empty
         ? { response: 1 }
         : await confirm({
              type: "warning",
              message: `Move "${folderName(selected)}" and all its contents to the trash?`,
              detail: `${plural(contents.clips, "clip", "clips")}, ${contents.otherFiles} other ${contents.otherFiles === 1 ? "file" : "files"}, ${plural(contents.folders, "subfolder", "subfolders")}.`,
              buttons: ["Cancel", "Move to trash"],
              defaultId: 0,
              cancelId: 0,
           });
      if (result.response !== 1) return false;
      await collections.trashFolder(selected, contents.fingerprint, (directory) => shell.trashItem(directory));
      action("folder-delete");
      return true;
   });
   router.handle("deleteClip", async (id, shareId, scope) => {
      const clipId = idSchema.parse(id);
      const shareableId = shareId === undefined ? undefined : idSchema.parse(shareId);
      const selection = scope === undefined ? undefined : z.literal("shareables").parse(scope);
      if (collections.pendingJobs.some((job) => job.clipId === clipId)) throw new Error(libraryMessages.shareablePending);
      const result = await confirm({
         type: "warning",
         message: shareableId
            ? "Move this shareable to the trash?"
            : selection === "shareables"
              ? "Move all shareables for this clip to the trash?"
              : "Move this clip and its shareables to the trash?",
         buttons: ["Cancel", "Move to trash"],
         defaultId: 0,
         cancelId: 0,
      });
      if (result.response === 1) await trash(clipId, shareableId, selection);
   });
   router.handle("deleteClips", async (ids) => {
      const clipIds = z.array(idSchema).min(1).max(10_000).parse(ids);
      if (collections.pendingJobs.some((job) => clipIds.includes(job.clipId))) throw new Error(libraryMessages.shareablePending);
      const result = await confirm({
         type: "warning",
         message: `Move ${plural(clipIds.length, "clip and its shareables", "clips and their shareables")} to the trash?`,
         buttons: ["Cancel", "Move to trash"],
         defaultId: 0,
         cancelId: 0,
      });
      if (result.response !== 1) return;
      let failure: unknown;
      for (const clipId of clipIds)
         try {
            await trash(clipId);
         } catch (error) {
            failure ??= error;
         }
      if (failure) throw failure;
   });
   router.handle("reorderCategory", (id, beforeId) => collections.reorderCategory(idSchema.parse(id), idSchema.nullable().parse(beforeId)));
   router.handle("category", async (operation, value) => {
      const request = categoryRequest.parse(value);
      switch (z.enum(["create", "update", "delete", "assign", "toggle"]).parse(operation)) {
         case "create": {
            const clipId = request.clipId === undefined ? undefined : idSchema.parse(request.clipId);
            const before = clipId === undefined ? undefined : tagsOf(clipId);
            await collections.createCategory(request.name ?? "New tag", request.color ?? defaultTagColor, request.icon ?? "tag", clipId);
            action("tag-create");
            if (clipId !== undefined && before) recordTags(clipId, before);
            return;
         }
         case "update":
            await collections.updateCategory(idSchema.parse(request.id), request.name ?? "", request.color ?? defaultTagColor, request.icon ?? "tag");
            return;
         case "delete":
            await collections.deleteCategory(idSchema.parse(request.id));
            action("tag-delete");
            return;
         case "assign": {
            const clipId = idSchema.parse(request.clipId);
            const before = tagsOf(clipId);
            await collections.assignCategories(clipId, request.categoryIds ?? []);
            recordTags(clipId, before);
            return;
         }
         case "toggle": {
            const clipId = idSchema.parse(request.clipId);
            const before = tagsOf(clipId);
            await collections.toggleCategory(clipId, idSchema.parse(request.id));
            recordTags(clipId, before);
            return;
         }
      }
   });
   router.handle("clipViewed", (id) => collections.markViewed(idSchema.parse(id)));
   router.handle("keyframes", (id) => collections.keyframeStrip(idSchema.parse(id)));
   router.handle("recordView", (value) => {
      const event = viewEventSchema.parse(value);
      if (collections.clips.some((clip) => clip.id === event.clipId)) stats.record(event);
   });
   router.handle("trimClip", async (id, start, end, mode) => {
      const clipId = idSchema.parse(id);
      const range = z.object({ start: z.number().finite().min(0), end: z.number().finite().positive() }).parse({ start, end });
      const result = await collections.trimClip(clipId, range.start, range.end, z.enum(["copy", "replace"]).parse(mode));
      if (result) action("trim", clipId);
      return result;
   });
   router.handle("refresh", async () => {
      await collections.refresh();
   });
}
