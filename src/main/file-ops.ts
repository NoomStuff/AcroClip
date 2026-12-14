import { constants } from "node:fs";
import { copyFile, link, lstat, open, rename, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";

export const normal = (path: string) => (process.platform === "win32" ? path.toLowerCase() : path);
export const safeRelative = (path: string) => !isAbsolute(path) && !path.split(/[\\/]/).includes("..");
export const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code ?? "";

export async function publishWithoutOverwrite(source: string, destination: string): Promise<void> {
   try {
      await link(source, destination);
   } catch (error) {
      if (!["ENOTSUP", "ENOSYS", "EPERM", "EXDEV"].includes(errorCode(error))) throw error;
      // Removable drives may lack hard links, so the exclusive copy still protects existing files.
      await copyFile(source, destination, constants.COPYFILE_EXCL);
   }
}

export const pathExists = (path: string) =>
   lstat(path).then(
      () => true,
      (error: unknown) => {
         if (["ENOENT", "ENOTDIR"].includes(errorCode(error))) return false;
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
      const code = errorCode(error);
      if (["ENOTSUP", "ENOSYS", "EPERM"].includes(code)) return rename(path, destination);
      if (code !== "EXDEV") throw error;
      try {
         await copyFile(path, destination, constants.COPYFILE_EXCL);
      } catch (failure) {
         if (errorCode(failure) !== "EEXIST") await rm(destination, { force: true });
         throw failure;
      }
   }
}

/** Windows refuses to replace a file another program briefly holds open, so a busy file gets a few more tries. */
export async function replaceFile(source: string, destination: string): Promise<void> {
   for (let attempt = 0; ; attempt++) {
      try {
         await rename(source, destination);
         return;
      } catch (error) {
         if (attempt >= 4 || !["EPERM", "EBUSY", "EACCES"].includes(errorCode(error))) throw error;
         await new Promise((resolve) => setTimeout(resolve, 250));
      }
   }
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
