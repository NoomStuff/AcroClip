import { basename, dirname, join } from "node:path";
import { promises as fs } from "original-fs";

// The portable launcher unpacks to `ns*.tmp`, and up to 0.45.0 it also copied the app to a folder with a fixed 27-character name.
const launcherFolder = /^ns[a-z][0-9A-F]{1,4}\.tmp$/;
const fixedFolder = /^[0-9A-Za-z]{27}$/;
const claimed = "acroclip-leftover-";
const executables = ["AcroClip-app.exe", "AcroClip.exe"];
// The launcher deletes the executables first, so the recorder identifies a folder it only got halfway through.
const markers = ["AcroClip-app.exe", join("resources", "recorder", "acroclip-recorder.exe")];

const isFolder = (path: string) =>
   fs.lstat(path).then(
      (entry) => entry.isDirectory(),
      () => false
   );

async function holdsApp(folder: string): Promise<boolean> {
   if (!(await isFolder(folder))) return false;
   const found = await Promise.all(
      markers.map((marker) =>
         fs.lstat(join(folder, marker)).then(
            (entry) => entry.isFile(),
            () => false
         )
      )
   );
   return found.includes(true);
}

/** Windows refuses to rename a folder, even to its own name, while a launcher stands in it or one of its files is open. */
async function inUse(folder: string, apps: string[] = []): Promise<boolean> {
   try {
      await fs.rename(folder, folder);
      // A running program doesn't block the rename, but it can't be opened for writing.
      for (const path of apps.flatMap((app) => executables.map((name) => join(app, name))))
         await fs.open(path, "r+").then(
            (file) => file.close(),
            (error: NodeJS.ErrnoException) => {
               if (error.code !== "ENOENT") throw error;
            }
         );
      return false;
   } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ENOENT";
   }
}

/**
 * Removes what earlier runs of the portable left in the temp folder. Windows ends the launcher at sign-out before it can delete its files.
 * Does nothing unless `executable` runs from a launcher's folder. Returns how many folders it removed.
 */
export async function removePortableLeftovers(executable: string): Promise<number> {
   const own = dirname(dirname(executable));
   if (!launcherFolder.test(basename(own)) || basename(dirname(executable)) !== "app") return 0;
   const temp = dirname(own);
   const names = (await fs.readdir(temp, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
   const fixed = names.filter((name) => fixedFolder.test(name)).map((name) => join(temp, name));

   const isLeftover = async (name: string): Promise<boolean> => {
      const folder = join(temp, name);
      if (fixedFolder.test(name)) return (await holdsApp(folder)) && !(await inUse(folder, [folder]));
      if (!launcherFolder.test(name) || name === basename(own)) return false;
      const app = join(folder, "app");
      const unpacked = join(folder, "7z-out");
      if (!(await holdsApp(app)) && !(await holdsApp(unpacked))) return false;
      if (await inUse(folder, [app])) return false;
      if (await isFolder(app)) return true;
      // An older launcher copies from here while it stands in its fixed folder. This check has to come last, as it moves there from here.
      return !(await Promise.all(fixed.map((path) => inUse(path)))).includes(true);
   };

   let removed = 0;
   for (const name of names) {
      try {
         let folder = join(temp, name);
         if (!name.startsWith(claimed)) {
            if (!(await isLeftover(name))) continue;
            // Taking the whole folder at once fails if a copy got to it first, and marks it for the next start if this one is cut short.
            const taken = join(temp, claimed + name);
            await fs.rename(folder, taken);
            folder = taken;
         }
         await fs.rm(folder, { recursive: true, force: true });
         removed++;
      } catch {
         // Something still holds it. The next start tries again.
      }
   }
   return removed;
}
