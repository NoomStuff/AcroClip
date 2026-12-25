import { constants } from "node:fs";
import { copyFile, link, lstat, open, rename, rm } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const normal = (path: string) => (process.platform === "win32" ? path.toLowerCase() : path);
/** Whether a stored path stays inside the folder it's relative to. On Windows, `C:name` doesn't. */
export const safeRelative = (path: string) =>
   !isAbsolute(path) && !(process.platform === "win32" && path.includes(":")) && !(path.includes("..") && path.split(/[\\/]/).includes(".."));
/** `resolve` for a relative path that is safe, without its cost, since this runs for every clip. */
export const inFolder = (folder: string, path: string) =>
   sep === "\\" && path.includes("/") ? resolve(folder, path) : folder.endsWith(sep) ? folder + path : folder + sep + path;
export function withinRoot(root: string, path: string): boolean {
   const rel = relative(normal(resolve(root)), normal(resolve(path)));
   return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
export const missingFile = (error: unknown) => ["ENOENT", "ENOTDIR"].includes(errorCode(error));
/** Reads fail like this for folders only the system can open, such as `lost+found` at the root of a drive. */
export const deniedFile = (error: unknown) => ["EACCES", "EPERM"].includes(errorCode(error));
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code ?? "";

/** Removable drives may lack hard links. Windows calls a link on exFAT an invalid function, which Node reports as `EISDIR`. */
const linkless = (error: unknown) => ["ENOTSUP", "ENOSYS", "EPERM", "EISDIR"].includes(errorCode(error));

/** Windows can't rename or delete a file while ffmpeg or a virus scanner reads it, so that gets a few more tries. */
async function renameOnceFree(from: string, to: string): Promise<void> {
   for (let attempt = 0; ; attempt++) {
      try {
         return await rename(from, to);
      } catch (error) {
         if (attempt >= 4 || !["EPERM", "EBUSY", "EACCES"].includes(errorCode(error))) throw error;
         await new Promise((resolve) => setTimeout(resolve, 250));
      }
   }
}

/** Gives a file a second name, or a copy where the drive can't do that. Never replaces another file. */
export async function linkWithoutOverwrite(source: string, destination: string): Promise<void> {
   try {
      await link(source, destination);
   } catch (error) {
      if (!linkless(error) && errorCode(error) !== "EXDEV") throw error;
      await copyFile(source, destination, constants.COPYFILE_EXCL);
      await flushFile(destination);
   }
}

/** Moves a file without replacing another one. Fails with everything as it was. */
export async function moveWithoutOverwrite(source: string, destination: string): Promise<void> {
   try {
      await link(source, destination);
   } catch (error) {
      if (linkless(error)) return moveToReservedName(source, destination);
      if (errorCode(error) !== "EXDEV") throw error;
      await copyFile(source, destination, constants.COPYFILE_EXCL);
   }
   try {
      await rm(source, { maxRetries: 4, retryDelay: 100 });
   } catch (error) {
      await rm(destination, { force: true });
      throw error;
   }
}
/** Moves a file to `destination`, or to the same name with a number when that's taken. Returns where it went. */
export async function moveToFreeName(source: string, destination: string): Promise<string> {
   const extension = extname(destination);
   for (let number = 1; ; number++) {
      const path = number === 1 ? destination : `${destination.slice(0, -extension.length)} (${number})${extension}`;
      try {
         await moveWithoutOverwrite(source, path);
         return path;
      } catch (error) {
         if (errorCode(error) !== "EEXIST" || number >= 1000) throw error;
      }
   }
}
/** A rename would replace a file, so an empty one takes the name first and is the only one it can replace. */
async function moveToReservedName(source: string, destination: string): Promise<void> {
   await (await open(destination, "wx")).close();
   try {
      await renameOnceFree(source, destination);
   } catch (error) {
      await rm(destination, { force: true });
      throw error;
   }
}

/** Waits until the drive holds the file, so a power cut can't take it after the last other copy is gone. Some drives take ten seconds. */
export async function flushFile(path: string): Promise<void> {
   const handle = await open(path, "r+");
   try {
      await handle.sync();
   } finally {
      await handle.close();
   }
}

export const pathExists = (path: string) =>
   lstat(path).then(
      () => true,
      (error: unknown) => {
         if (missingFile(error)) return false;
         throw error;
      }
   );

/**
 * A hard link keeps the clip in place until its trim replaces it. Drives without links get a move instead,
 * and a clip on another drive than its collection gets a copy, so the clip stays put until the copy is whole.
 */
export async function keepOriginal(path: string, destination: string): Promise<void> {
   try {
      await link(path, destination);
   } catch (error) {
      if (linkless(error)) return rename(path, destination);
      if (errorCode(error) !== "EXDEV") throw error;
      try {
         await copyFile(path, destination, constants.COPYFILE_EXCL);
      } catch (failure) {
         if (errorCode(failure) !== "EEXIST") await rm(destination, { force: true });
         throw failure;
      }
   }
}

/** A hidden name beside `path` for the file a replace moves out of the way. */
export const asideName = (path: string) => join(dirname(path), `.acroclip-old-${randomUUID()}${extname(path)}`);

/**
 * Windows refuses to rename over a file anything has open, AcroClip's own player included, but lets an open file move.
 * So the old file moves to `aside` first and is deleted once the new one is in place.
 */
export async function replaceFile(source: string, destination: string, aside = asideName(destination)): Promise<void> {
   let moved = true;
   await renameOnceFree(destination, aside).catch((error: unknown) => {
      if (!missingFile(error)) throw error;
      moved = false;
   });
   try {
      await rename(source, destination);
   } catch (error) {
      if (moved) await rename(aside, destination).catch(() => undefined);
      throw error;
   }
   if (moved) await rm(aside, { force: true }).catch(() => undefined);
}

/** Sampled identity is for recovery, not security or duplicate deletion. */
export async function fileIdentity(path: string): Promise<string> {
   const handle = await open(path, "r");
   try {
      const size = (await handle.stat()).size;
      const hash = createHash("sha256").update(String(size));
      for (const position of new Set([0, Math.max(0, size - 65536)])) {
         const buffer = Buffer.alloc(Math.min(size, 65536));
         const result = await handle.read(buffer, 0, buffer.length, position);
         hash.update(buffer.subarray(0, result.bytesRead));
      }
      return hash.digest("hex");
   } finally {
      await handle.close();
   }
}
