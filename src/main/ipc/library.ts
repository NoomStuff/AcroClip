import { dialog, shell } from "electron";
import { z } from "zod";
import type { NoticeOptions, Preferences } from "../../shared/types";
import { defaultTagColor } from "../../shared/palette";
import { shareableTargetAllowed } from "../../shared/shareable-target";
import type { StatsAction } from "../../shared/stats";
import { viewEventSchema } from "../../shared/stats-log";
import { ViewRule } from "../../shared/view-rule";
import { categoryRequest, idSchema } from "../../shared/validation";
import type { CollectionService } from "../collection";
import type { Deletion } from "../collection-edits";
import type { HeldDeletions } from "../held-deletions";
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
   held: HeldDeletions;
   /** Hears of files deleted without the trash. */
   spaceFreed: () => void;
   notice: (message: string, options: NoticeOptions) => void;
}

const clipIdsSchema = z.array(idSchema).min(1).max(10_000);
const tracksSchema = z.array(z.number().int().min(0).max(63)).max(64);
const folderPathSchema = z.string().max(4096);
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
const folderName = (path: string) => path.split(/[\\/]/).at(-1);

type StatsRecord = Pick<StatsLog, "record">;

export function trashClips(collections: CollectionService, stats: StatsRecord, picked: Deletion[]): Promise<void> {
   return collections.deleteFiles(
      picked.filter(({ id }) => collections.clip(id)),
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
}

export function registerLibraryIpc(
   router: IpcRouter,
   { collections, stats, preferences, assertFolderChangesAllowed, window, held, spaceFreed, notice }: LibraryIpcOptions
): void {
   const confirm = (options: Electron.MessageBoxOptions) => (window.current ? dialog.showMessageBox(window.current, options) : dialog.showMessageBox(options));
   const action = (name: StatsAction, clipId?: string) => stats.record({ type: "action", action: name, ...(clipId ? { clipId } : {}) });
   const inspect = async (path: unknown) => {
      assertFolderChangesAllowed();
      const selected = folderPathSchema.parse(path);
      const contents = await collections.edits.inspectFolder(selected);
      const empty = !contents.clips && !contents.otherFiles && !contents.folders;
      return { selected, contents, empty };
   };

   const announce = () => {
      const last = held.last;
      if (!last) return window.send({ type: "notice-clear", key: "undo-delete" });
      const name = last.length === 1 ? collections.clip(last[0]!)?.name : plural(last.length, "clip", "clips");
      const all = held.count === 1 ? "clip" : `${held.count} clips`;
      const detail = held.count === last.length ? (last.length === 1 ? name : undefined) : `Last one: ${name}`;
      notice(`Moving ${all} to the trash`, { undo: true, key: "undo-delete", ...(detail ? { detail } : {}) });
   };
   const hold = async (ids: string[]) => {
      if (collections.pendingJobs.some((job) => ids.includes(job.clipId))) throw new Error(libraryMessages.shareablePending);
      await collections.setDeleting(ids, true);
      held.hold(ids);
      announce();
   };

   router.handle("createShareable", (id, target, part) => {
      const clipId = idSchema.parse(id);
      const targetMB = target === undefined ? preferences().shareSizeMB : z.number().min(1).max(2000).parse(target);
      const clip = collections.clip(clipId);
      if (!clip) throw new Error(libraryMessages.clipGone);
      const range = z
         .object({ start: z.number().finite().min(0), end: z.number().finite().positive(), off: tracksSchema.optional() })
         .optional()
         .parse(part);
      if (!range && !shareableTargetAllowed(clip.size, targetMB)) throw new Error("The clip is already smaller than that. Choose a smaller size.");
      return collections.createShareable(clipId, targetMB, false, range);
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
      if (!shareableId && !selection) return hold([clipId]);
      if (collections.pendingJobs.some((job) => job.clipId === clipId)) throw new Error(libraryMessages.shareablePending);
      await trashClips(collections, stats, [{ id: clipId, shareableId, scope: selection }]);
      spaceFreed();
   });
   router.handle("deleteClips", (ids) => hold(clipIdsSchema.parse(ids)));
   router.handle("undoDelete", async () => {
      const ids = held.undo();
      if (!ids) throw new Error("It's too late to undo that here. The files are in your trash.");
      await collections.setDeleting(ids, false);
      announce();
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
   router.handle("setCover", (id, at) => collections.setCover(idSchema.parse(id), z.number().finite().min(0).nullable().parse(at)));
   router.handle("setNotes", (id, notes) => collections.setNotes(idSchema.parse(id), z.string().max(10_000).parse(notes)));
   router.handle("keyframes", (id) => collections.keyframeStrip(idSchema.parse(id)));
   const views = new ViewRule();
   router.handle("recordView", async (value) => {
      const event = viewEventSchema.parse(value);
      if (!collections.clip(event.clipId)) return;
      stats.record(event);
      if (views.counts(event, Date.now())) await collections.markWatched(event.clipId);
   });
   router.handle("trimClip", async (id, start, end, mode, off) => {
      const clipId = idSchema.parse(id);
      const range = z.object({ start: z.number().finite().min(0), end: z.number().finite().positive() }).parse({ start, end });
      const result = await collections.trimClip(clipId, range.start, range.end, z.enum(["copy", "replace"]).parse(mode), tracksSchema.optional().parse(off));
      if (result) action("trim", clipId);
      return result;
   });
   router.handle("trimSources", (id) => collections.trimSources(idSchema.parse(id)));
   router.handle("cleanUpNow", async () => {
      if (collections.pendingJobs.length) throw new Error(libraryMessages.shareablesPending);
      await collections.cleanUp(0, Date.now() + 1000);
      spaceFreed();
      await collections.scan();
   });
   router.handle("refresh", async () => {
      await collections.refresh();
   });
}
