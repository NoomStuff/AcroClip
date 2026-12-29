import { app, shell } from "electron";
import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { z } from "zod";
import type { StatsAction } from "../../shared/stats";
import { helperPath } from "../app-paths";
import { copyFilesToClipboard } from "../clipboard-file";
import type { CollectionService } from "../collection";
import { withinRoot } from "../file-ops";
import { errorMessage } from "../error-message";
import { openPath } from "../launch-environment";
import { keyframeBefore } from "../keyframes";
import { LoudnessCache } from "../loudness-cache";
import { trayIcon } from "../main-window";
import { loudnessEnvelope, probe } from "../media";
import { OpenWith, openWithPlatform } from "../open-with";
import { samePath } from "../safety";
import type { StatsLog } from "../stats";
import type { IpcRouter } from "./router";
import { libraryMessages } from "../library-messages";

interface FilesIpcOptions {
   collections: CollectionService;
   stats: Pick<StatsLog, "record">;
   notice: (message: string) => void;
}

export interface PlaybackRequests {
   /** The window that asked for playback went away, so its preparation stops. */
   cancel: () => void;
}

const trackSchema = z.union([z.number().int().min(0).max(63), z.array(z.number().int().min(0).max(63)).min(1).max(64)]);

/** Files the window names by path: collection clips and shareables, opened, shown, copied, dragged, played and measured. */
export function registerFilesIpc(router: IpcRouter, { collections, stats, notice }: FilesIpcOptions): PlaybackRequests {
   const trustedPath = (path: unknown): string => {
      const full = resolve(z.string().max(4096).parse(path));
      if (!samePath(resolve(collections.root), full) && !collections.owner(full)) throw new Error(libraryMessages.videoOutside);
      const actual = realpathSync(full);
      if (!withinRoot(collections.root, actual)) throw new Error(libraryMessages.videoOutside);
      return actual;
   };
   const trustedPaths = (paths: unknown): string[] =>
      z
         .array(z.unknown())
         .min(1)
         .max(10_000)
         .parse(Array.isArray(paths) ? paths : [paths])
         .map(trustedPath);
   const ownerAction = (path: string, name: StatsAction) => {
      const owner = collections.owner(path);
      if (owner) stats.record({ type: "action", action: name, clipId: owner.clipId });
   };
   const shared = (paths: readonly string[], method: "clipboard" | "drag") => {
      void collections.markShared(paths).catch(() => undefined);
      for (const path of paths) {
         const owner = collections.owner(path);
         if (owner && owner.file !== "untrimmed") stats.record({ type: "copy", clipId: owner.clipId, file: owner.file, method });
      }
   };

   router.handle("copyFile", async (path) => {
      const files = trustedPaths(path);
      await copyFilesToClipboard(files, process.platform === "win32" ? helperPath("acroclip-notifier") : undefined);
      shared(files, "clipboard");
   });
   router.handle("reveal", (path) => {
      const selected = trustedPath(path);
      if (samePath(selected, collections.root)) void openPath(selected);
      else shell.showItemInFolder(selected);
      ownerAction(selected, "reveal");
   });
   router.handle("openFile", async (path) => {
      const selected = trustedPath(path);
      const failure = await openPath(selected);
      if (failure)
         throw new Error(
            `Couldn't open ${basename(selected)}. Choose a default app for ${extname(selected).toLowerCase() || "these"} files in your system settings.`
         );
      ownerAction(selected, "open");
   });
   const openWith = new OpenWith(
      openWithPlatform({
         helper: helperPath("acroclip-notifier"),
         icon: async (path) => (await app.getFileIcon(path, { size: "normal" })).toDataURL(),
      })
   );
   router.handle("openWithApps", (path) => openWith.list(trustedPath(path)));
   router.handle("openWith", async (path, appId) => {
      const selected = trustedPath(path);
      await openWith.open(selected, z.string().min(1).max(4096).parse(appId));
      ownerAction(selected, "open");
   });
   router.handle("chooseOpenWith", (path) => openWith.choose(trustedPath(path)));
   router.on("dragFile", (event, path) => {
      try {
         const files = trustedPaths(path);
         event.sender.startDrag({ file: files[0]!, files, icon: trayIcon() });
         shared(files, "drag");
      } catch (error) {
         notice(errorMessage(error));
      }
   });

   const loudness = new Map<string, Promise<number[]>>();
   app.once("will-quit", () => void collections.previews.flushLoudness());
   let loudnessJob: { key: string; envelope: Promise<number[]>; controller: AbortController } | undefined;
   router.handle("loudness", async (path, known) => {
      const source = trustedPath(path);
      if (known === true) return (await collections.storedLoudness(source))?.levels ?? [];
      const file = await stat(source);
      const key = LoudnessCache.key(process.platform === "win32" ? source.toLowerCase() : source, file.size, file.mtimeMs);
      const cached = loudness.get(key);
      if (cached) return cached;
      const stored = await collections.storedLoudness(source);
      if (stored?.levels) {
         loudness.set(key, Promise.resolve(stored.levels));
         return stored.levels;
      }
      if (loudnessJob) {
         loudnessJob.controller.abort();
         if (loudness.get(loudnessJob.key) === loudnessJob.envelope) loudness.delete(loudnessJob.key);
      }
      const controller = new AbortController();
      const { signal } = controller;
      const owner = collections.owner(source);
      const clip = owner?.file === "clip" ? collections.clip(owner.clipId) : undefined;
      const measured =
         clip && clip.duration > 0 && clip.tracks.length
            ? Promise.resolve({ duration: clip.duration, tracks: clip.tracks.length })
            : probe(source, { signal, belowNormal: true }).then((info) => ({ duration: info.duration, tracks: info.tracks.length }));
      const envelope = measured.then(({ duration, tracks }) => (tracks ? loudnessEnvelope(source, duration, 240, { signal }) : []));
      const job = { key, envelope, controller };
      loudnessJob = job;
      loudness.set(key, envelope);
      try {
         const levels = await envelope;
         if (stored) void collections.previews.storeLoudness(stored.key, levels).catch(() => undefined);
         return levels;
      } catch (error) {
         if (loudness.get(key) === envelope) loudness.delete(key);
         if (signal.aborted) return [];
         throw error;
      } finally {
         if (loudnessJob === job) loudnessJob = undefined;
      }
   });

   router.handle("keyframe", (path, time) => keyframeBefore(trustedPath(path), z.number().finite().nonnegative().parse(time)));

   let playbackRequest: { id: string; controller: AbortController } | undefined;
   router.handle("playback", async (path, track, requestId, options) => {
      const source = trustedPath(path);
      const selection = track === undefined ? undefined : trackSchema.parse(track);
      const preparation = z.object({ compatible: z.boolean().optional() }).strict().optional().parse(options) ?? {};
      if (requestId === undefined) return collections.playback(source, selection, undefined, preparation);
      const id = z.string().uuid().parse(requestId);
      playbackRequest?.controller.abort();
      const request = { id, controller: new AbortController() };
      playbackRequest = request;
      try {
         return await collections.playback(source, selection, request.controller.signal, preparation);
      } catch (error) {
         // Resolve, not reject, when the viewer moved on, or every quick switch logs a stack trace.
         if (request.controller.signal.aborted) return null;
         throw error;
      } finally {
         if (playbackRequest === request) playbackRequest = undefined;
      }
   });
   router.handle("cancelPlayback", (requestId) => {
      if (playbackRequest?.id === z.string().uuid().parse(requestId)) playbackRequest.controller.abort();
   });
   return { cancel: () => playbackRequest?.controller.abort() };
}
