import { dialog, shell } from "electron";
import { z } from "zod";
import type { Preferences } from "../../shared/types";
import { defaultTagColor } from "../../shared/palette";
import { shareableTargetAllowed } from "../../shared/shareable-target";
import type { StatsAction } from "../../shared/stats";
import { viewEventSchema } from "../../shared/stats-log";
import { categoryRequest, idSchema } from "../../shared/validation";
import type { CollectionService } from "../collection";
import type { Deletion } from "../collection-edits";
import type { StatsLog } from "../stats";
import type { IpcRouter } from "./router";
import type { MainWindow } from "../main-window";
import { libraryMessages } from "../library-messages";

interface LibraryIpcOptions {
   collections: CollectionService;
   stats: Pick<StatsLog, "record">;
   preferences: () => Preferences;
   /** Throws while clip saves could land in a folder that moves. */
   assertFolderChangesAllowed: () => void;
   /** Parents confirmations, so they open over the app instead of behind it while its dialog waits. */
   window: MainWindow;
}

const clipIdsSchema = z.array(idSchema).min(1).max(10_000);
const folderPathSchema = z.string().max(4096);
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
const folderName = (path: string) => path.split(/[\\/]/).at(-1);

export function registerLibraryIpc(router: IpcRouter, { collections, stats, preferences, assertFolderChangesAllowed, window }: LibraryIpcOptions): void {
   const confirm = (options: Electron.MessageBoxOptions) => (window.current ? dialog.showMessageBox(window.current, options) : dialog.showMessageBox(options));
   const action = (name: StatsAction, clipId?: string) => stats.record({ type: "action", action: name, ...(clipId ? { clipId } : {}) });
   const inspect = async (path: unknown) => {
      assertFolderChangesAllowed();
      const selected = folderPathSchema.parse(path);
      const contents = await collections.edits.inspectFolder(selected);
      const empty = !contents.clips && !contents.otherFiles && !contents.folders;
      return { selected, contents, empty };
   };

   const trash = (picked: Deletion[]) =>
      collections.deleteFiles(
         picked,
         (path) => shell.trashItem(path),
         (clip, { shareableId, scope }) =>
            stats.record({
               type: "delete",
               clipId: clip.id,
               scope: shareableId ? "shareable" : (scope ?? "clip"),
               clipCreatedAt: clip.createdAt,
               duration: clip.duration,
               watched: !!clip.watched,
               ...(clip.applicationId ? { application: clip.applicationId } : {}),
            })
      );

   router.handle("createShareable", (id, target) => {
      const clipId = idSchema.parse(id);
      const targetMB = target === undefined ? preferences().shareSizeMB : z.number().min(1).max(2000).parse(target);
      const clip = collections.clip(clipId);
      if (!clip) throw new Error(libraryMessages.clipGone);
      if (!shareableTargetAllowed(clip.size, targetMB)) throw new Error("The clip is already smaller than that. Choose a smaller size.");
      return collections.createShareable(clipId, targetMB);
   });
   router.handle("cancelJob", (id) => collections.runner.cancel(idSchema.parse(id)));
   router.handle("renameClip", async (id, name) => {
      const clipId = idSchema.parse(id);
      await collections.edits.renameClip(clipId, z.string().trim().min(1).max(150).parse(name));
      action("rename", clipId);
   });
   router.handle("createFolder", async (parent, name) => {
      const created = await collections.edits.createFolder(folderPathSchema.parse(parent), z.string().max(150).parse(name));
      action("folder-create");
      return created;
   });
   router.handle("renameFolder", async (path, name) => {
      const renamed = await collections.edits.renameFolder(folderPathSchema.parse(path), z.string().max(150).parse(name));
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
      const moved = await collections.edits.moveFolder(selected, target, contents.fingerprint);
      action("folder-move");
      return moved;
   });
   router.handle("moveClips", (ids, destination) =>
      collections.edits.moveClips(clipIdsSchema.parse(ids), folderPathSchema.parse(destination), (clipId) => action("move", clipId))
   );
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
      await collections.edits.trashFolder(selected, contents.fingerprint, (directory) => shell.trashItem(directory));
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
      if (result.response === 1) await trash([{ id: clipId, shareableId, scope: selection }]);
   });
   router.handle("deleteClips", async (ids) => {
      const clipIds = clipIdsSchema.parse(ids);
      if (collections.pendingJobs.some((job) => clipIds.includes(job.clipId))) throw new Error(libraryMessages.shareablePending);
      const result = await confirm({
         type: "warning",
         message: `Move ${plural(clipIds.length, "clip and its shareables", "clips and their shareables")} to the trash?`,
         buttons: ["Cancel", "Move to trash"],
         defaultId: 0,
         cancelId: 0,
      });
      if (result.response === 1) await trash(clipIds.map((id) => ({ id })));
   });
   router.handle("reorderCategory", (id, beforeId) => collections.reorderCategory(idSchema.parse(id), idSchema.nullable().parse(beforeId)));
   router.handle("category", async (operation, value) => {
      const request = categoryRequest.parse(value);
      switch (z.enum(["create", "update", "delete"]).parse(operation)) {
         case "create": {
            const clipId = request.clipId === undefined ? undefined : idSchema.parse(request.clipId);
            await collections.createCategory(request.name ?? "New tag", request.color ?? defaultTagColor, request.icon ?? "tag", clipId);
            action("tag-create");
            if (clipId !== undefined) action("tag", clipId);
            return;
         }
         case "update":
            await collections.updateCategory(idSchema.parse(request.id), request.name ?? "", request.color ?? defaultTagColor, request.icon ?? "tag");
            return;
         case "delete":
            await collections.deleteCategory(idSchema.parse(request.id));
            action("tag-delete");
            return;
      }
   });
   router.handle("tagClips", async (ids, tagId, tagged) => {
      const [clipIds, id, on] = [clipIdsSchema.parse(ids), idSchema.parse(tagId), z.boolean().parse(tagged)];
      const changed = clipIds.filter((clipId) => collections.clip(clipId)?.categories.includes(id) === !on);
      await collections.tagClips(clipIds, id, on);
      for (const clipId of changed) action(on ? "tag" : "untag", clipId);
   });
   router.handle("clipViewed", (id) => collections.markViewed(idSchema.parse(id)));
   router.handle("keyframes", (id) => collections.keyframeStrip(idSchema.parse(id)));
   router.handle("recordView", (value) => {
      const event = viewEventSchema.parse(value);
      if (collections.clip(event.clipId)) stats.record(event);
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
