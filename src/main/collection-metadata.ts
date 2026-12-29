import { copyFile, link, open, readFile, rename, rm, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { z } from "zod";
import { saveTriggers } from "../shared/stats";
import { swapSchema, untrimmedSchema } from "./clip-trims";
import { fileStamp } from "./collection-files";
import { missingFile } from "./file-ops";
import { libraryMessages } from "./library-messages";

const categorySchema = z.object({ id: z.string(), name: z.string(), color: z.string(), icon: z.string().max(80).optional() });
const fileSchema = z.object({ relativePath: z.string(), absolutePath: z.string(), identity: z.string() });
const shareSchema = fileSchema.extend({
   id: z.string(),
   size: z.number().nonnegative(),
   targetMB: z.number().positive(),
   createdAt: z.number(),
   stamp: z.string().optional(),
   automatic: z.boolean().optional(),
   part: z
      .object({
         start: z.number(),
         end: z.number(),
         // The sources it leaves out, by their track in the recording it was made from.
         without: z.array(z.object({ index: z.number().int().nonnegative(), title: z.string() })).optional(),
      })
      .optional(),
   usedAt: z.number().optional(),
   // Still the previous trim's footage while a trim brings it up to date. Hidden until then.
   stale: z.boolean().optional(),
});
const previewSchema = z.object({
   stamp: z.string(),
   size: z.number().nonnegative(),
   info: z.object({
      duration: z.number().nonnegative(),
      width: z.number().nonnegative(),
      height: z.number().nonnegative(),
      frameRate: z.number().positive(),
      videoCodec: z.string(),
      tracks: z.array(z.object({ index: z.number(), title: z.string(), codec: z.string() })),
   }),
});
const clipSchema = fileSchema.extend({
   preview: previewSchema.optional().catch(undefined),
   previewUnavailable: z.boolean().optional(),
   // The file stamp at which this video couldn't be read, so it isn't tried and reported over and over.
   unreadable: z.string().optional(),
   application: z.object({ id: z.string().max(512), name: z.string().max(256).optional(), iconFile: z.string().max(4096).optional() }).optional(),
   id: z.string(),
   name: z.string(),
   source: z.string(),
   createdAt: z.number(),
   categories: z.array(z.string()),
   shareables: z.array(shareSchema),
   // First opened, which keeps a later save from merging it away. Watched is stricter, by ViewRule.
   viewedAt: z.number().optional(),
   watchedAt: z.number().optional(),
   editedAt: z.number().optional(),
   sharedAt: z.number().optional(),
   // Deleted a moment ago, while undo is still possible. Still set on the next open when AcroClip ended before the trash.
   deletingAt: z.number().optional(),
   mergedFrom: z.number().int().min(2).optional(),
   // The frame picked as thumbnail, in the file with this identity. For a trimmed clip that's its untrimmed recording,
   // so a pick that a trim crops off comes back once the trim is widened.
   cover: z.object({ identity: z.string(), at: z.number().nonnegative() }).optional().catch(undefined),
   notes: z.string().optional().catch(undefined),
   // What the person emptied here, so another folder's copy doesn't bring it back.
   emptied: z
      .array(z.enum(["categories", "notes", "cover"]))
      .optional()
      .catch(undefined),
   untrimmed: untrimmedSchema.optional().catch(undefined),
   // A copy of the capture details in the file's tag, which wins whenever the file has them.
   capture: z
      .object({
         mode: z.enum(["screen", "app", "auto"]),
         screen: z.string().max(256).optional(),
         trigger: z.enum(saveTriggers).optional(),
         session: z.number().int().nonnegative().optional(),
      })
      .optional()
      .catch(undefined),
   // The other app that recorded the clip, whose capture details AcroClip can't guess.
   recorder: z.literal("Medal").optional().catch(undefined),
});
const metadataSchema = z
   .object({
      version: z.literal(1),
      collectionId: z.string(),
      categories: z.array(categorySchema),
      clips: z.array(clipSchema),
      viewsTrackedSince: z.number().optional(),
      watchedTracked: z.literal(true).optional(),
      // The AcroClip version that wrote this.
      savedBy: z.string().max(100).optional().catch(undefined),
      applicationFolders: z.record(z.string().max(512), z.string().max(255)).optional(),
      swaps: z.array(swapSchema).optional(),
      // The collection open before this one, until what it knows about the same clips is copied here.
      carryFrom: z.string().optional().catch(undefined),
   })
   .superRefine((metadata, context) => {
      const unique = (ids: string[], path: (string | number)[]) => {
         if (new Set(ids).size !== ids.length) context.addIssue({ code: "custom", path, message: "Collection action identities must be unique." });
      };
      unique(
         metadata.clips.map((clip) => clip.id),
         ["clips"]
      );
      unique(
         metadata.categories.map((category) => category.id),
         ["categories"]
      );
      for (const [index, clip] of metadata.clips.entries())
         unique(
            clip.shareables.map((share) => share.id),
            ["clips", index, "shareables"]
         );
   })
   // Opening a clip used to be all it took to count as watched, so clips opened until then stay watched.
   .transform((metadata) => {
      if (metadata.watchedTracked) return metadata;
      const clips = metadata.clips.map((clip) => (clip.viewedAt === undefined ? clip : { ...clip, watchedAt: clip.watchedAt ?? clip.viewedAt }));
      return { ...metadata, clips, watchedTracked: true as const };
   });
export type Metadata = z.infer<typeof metadataSchema>;
export type StoredClip = Metadata["clips"][number];
export type StoredShare = StoredClip["shareables"][number];
export type StoredFile = z.infer<typeof fileSchema>;
export type StoredPreview = z.infer<typeof previewSchema>;

const emptyMetadata = (): Metadata => ({ version: 1, collectionId: randomUUID(), categories: [], clips: [], watchedTracked: true });

export const metadataPath = (root: string) => join(root, ".acroclip", "collection.json");
/** What the file holds, or nothing when it's missing or damaged. */
async function readMetadata(path: string): Promise<Metadata | undefined> {
   try {
      return metadataSchema.parse(JSON.parse(await readFile(path, "utf8")));
   } catch (error) {
      if (missingFile(error) || error instanceof SyntaxError || error instanceof z.ZodError) return undefined;
      throw error;
   }
}
/** What another collection folder knows about its clips, read without changing anything there. */
export async function readCollection(root: string): Promise<Metadata | undefined> {
   const path = metadataPath(root);
   return (await readMetadata(path)) ?? (await readMetadata(`${path}.bak`));
}
export function markEmptied(clip: StoredClip, field: NonNullable<StoredClip["emptied"]>[number]): void {
   clip.emptied = [...new Set([...(clip.emptied ?? []), field])];
}

/**
 * collection.json, written whole through a synced temporary file and renamed into place, with the previous good copy kept as `.bak`.
 * A file that can't be read and has no good backup locks changes, so nothing overwrites what might still be recovered by hand.
 */
export class MetadataStore {
   data: Metadata = emptyMetadata();
   writable = true;
   private path = "";
   private written: { snapshot: string; stamp: string } | undefined;
   private failed = false;
   private writes: Promise<void> = Promise.resolve();
   private queued: Promise<void> | undefined;
   private readonly prepare: (directory: string) => Promise<void>;
   private readonly version: () => string | undefined;
   constructor(prepare: (directory: string) => Promise<void>, version: () => string | undefined = () => undefined) {
      this.prepare = prepare;
      this.version = version;
   }

   reset(): void {
      this.data = emptyMetadata();
      this.writable = true;
      this.written = undefined;
      this.failed = false;
   }
   /** Reads `path`, or its backup when it's damaged. */
   async load(path: string): Promise<"loaded" | "restored" | "damaged"> {
      this.reset();
      this.path = path;
      let broken = false;
      for (const candidate of [path, `${path}.bak`]) {
         try {
            const text = await readFile(candidate, "utf8");
            this.data = metadataSchema.parse(JSON.parse(text));
            if (candidate === path) this.written = { snapshot: text, stamp: fileStamp(await stat(path, { bigint: true })) };
            this.data.viewsTrackedSince ??= Date.now();
            const version = this.version();
            if (version && this.data.savedBy !== version) {
               // The usual backup holds only the last change, so an update keeps what the version before it wrote.
               await copyFile(candidate, `${path}.pre-update`).catch(() => undefined);
               this.data.savedBy = version;
            }
            return broken ? "restored" : "loaded";
         } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") broken = true;
         }
      }
      if (!broken) {
         this.data.viewsTrackedSince = Date.now();
         return "loaded";
      }
      this.writable = false;
      return "damaged";
   }
   /** Every queued write has finished, whether or not it succeeded. */
   settled(): Promise<void> {
      return this.writes.then(
         () => undefined,
         () => undefined
      );
   }
   /** Whether the file on disk is still the one this store last read or wrote, and nothing waits to be written again. */
   async current(): Promise<boolean> {
      if (!this.writable) return true;
      if (this.failed) return false;
      try {
         return this.written?.stamp === fileStamp(await stat(this.path, { bigint: true }));
      } catch (error) {
         if (!missingFile(error)) throw error;
         return false;
      }
   }
   /** Whether another collection's file took this one's place, as when the drive it's on was only connected later. */
   async replaced(): Promise<boolean> {
      if (!this.path || (await this.current())) return false;
      return this.foreign(await readMetadata(this.path));
   }
   private foreign(found: Metadata | undefined): boolean {
      return !!found && found.collectionId !== this.data.collectionId;
   }
   /** Resolves once everything changed before this call is on disk. Calls that wait for the same write share it. */
   async write(): Promise<void> {
      if (!this.writable) throw new Error(libraryMessages.locked);
      this.queued ??= this.writes = this.settled().then(() => {
         this.queued = undefined;
         return this.save().then(
            () => void (this.failed = false),
            (error: unknown) => {
               this.failed = true;
               throw error;
            }
         );
      });
      await this.queued;
   }
   private async save(): Promise<void> {
      const path = this.path;
      const snapshot = JSON.stringify(this.data);
      const existing = await stat(path, { bigint: true }).catch(() => undefined);
      const ours = !!existing && this.written?.stamp === fileStamp(existing);
      if (ours && this.written?.snapshot === snapshot) return;
      await this.prepare(dirname(path));
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
         const handle = await open(temporary, "wx");
         try {
            await handle.writeFile(snapshot);
            await handle.sync();
         } finally {
            await handle.close();
         }
         const found = ours ? undefined : await readMetadata(path);
         if (this.foreign(found)) throw new Error(libraryMessages.collectionChanged);
         // Never rotate a damaged primary over the known-good recovery copy.
         if (ours || found) await this.backUp(path);
         await rename(temporary, path);
         this.written = { snapshot, stamp: fileStamp(await stat(path, { bigint: true })) };
      } finally {
         await rm(temporary, { force: true });
      }
   }
   /** The file about to be replaced lives on as the backup. A second name for it is enough where drives allow that. */
   private async backUp(path: string): Promise<void> {
      const spare = `${path}.${randomUUID()}.bak`;
      try {
         await link(path, spare);
         await rename(spare, `${path}.bak`);
      } catch {
         await copyFile(path, `${path}.bak`);
      } finally {
         await rm(spare, { force: true });
      }
   }

   find(id: string): StoredClip | undefined {
      return this.data.clips.find((clip) => clip.id === id);
   }
   stored(id: string): StoredClip {
      const clip = this.find(id);
      if (!clip) throw new Error(libraryMessages.clipGone);
      return clip;
   }

   /** Adds a tag, and gives it to `clip` when there is one. */
   createCategory(name: string, color: string, icon: string, clip: StoredClip | undefined): string {
      const cleaned = name.trim();
      if (!cleaned || cleaned.length > 80) throw new Error("Tag names need 1 to 80 characters.");
      if (icon.length > 80) throw new Error("Choose a valid tag icon.");
      if (!/^#[\da-f]{6}$/i.test(color)) throw new Error("Choose a valid tag color.");
      this.uniqueName(cleaned);
      const id = randomUUID();
      this.data.categories.push({ id, name: cleaned, color, icon });
      if (clip) this.assign(clip, [...clip.categories, id]);
      return id;
   }
   updateCategory(id: string, name: string, color: string, icon: string): void {
      const category = this.data.categories.find((item) => item.id === id);
      if (!category) throw new Error(libraryMessages.tagGone);
      const cleaned = name.trim();
      if (!cleaned || cleaned.length > 80 || !/^#[\da-f]{6}$/i.test(color) || icon.length > 80) throw new Error("Choose a valid tag name, color and icon.");
      this.uniqueName(cleaned, id);
      Object.assign(category, { name: cleaned, color, icon });
   }
   /** Moves a tag before `beforeId`, or to the end. False when it's already there. */
   reorderCategory(id: string, beforeId: string | null): boolean {
      const categories = this.data.categories;
      const category = categories.find((item) => item.id === id);
      if (!category || (beforeId !== null && !categories.some((item) => item.id === beforeId))) throw new Error(libraryMessages.tagGone);
      if (id === beforeId) return false;
      const next = categories.filter((item) => item.id !== id);
      next.splice(beforeId === null ? next.length : next.findIndex((item) => item.id === beforeId), 0, category);
      this.data.categories = next;
      return true;
   }
   deleteCategory(id: string): void {
      this.data.categories = this.data.categories.filter((category) => category.id !== id);
      for (const clip of this.data.clips)
         if (clip.categories.includes(id))
            this.setCategories(
               clip,
               clip.categories.filter((category) => category !== id)
            );
   }
   tagClips(ids: readonly string[], id: string, tagged: boolean): void {
      if (!this.data.categories.some((category) => category.id === id)) throw new Error(libraryMessages.tagGone);
      const picked = new Set(ids);
      const clips = this.data.clips.filter((clip) => picked.has(clip.id));
      if (!clips.length) throw new Error(libraryMessages.clipGone);
      for (const clip of clips) this.assign(clip, tagged ? [...clip.categories, id] : clip.categories.filter((category) => category !== id));
   }
   setNotes(id: string, notes: string): void {
      const clip = this.stored(id);
      const kept = notes.trim() ? notes.trimEnd() : undefined;
      if (clip.notes && !kept) markEmptied(clip, "notes");
      clip.notes = kept;
      clip.editedAt ??= Date.now();
   }
   private assign(clip: StoredClip, ids: string[]): void {
      this.setCategories(clip, [...new Set(ids)]);
      clip.editedAt ??= Date.now();
   }
   private setCategories(clip: StoredClip, ids: string[]): void {
      if (clip.categories.length && !ids.length) markEmptied(clip, "categories");
      clip.categories = ids;
   }
   private uniqueName(name: string, except?: string): void {
      if (this.data.categories.some((category) => category.id !== except && category.name.toLowerCase() === name.toLowerCase()))
         throw new Error("A tag with that name already exists.");
   }
}
