import { constants, existsSync, type Dirent } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";

export const realCopyHelp = `--real-copy[=GB|all]  Run on a copy of your real AcroClip data in .cache/real-copy. Copies the
                      profile and the collection's .acroclip, plus the newest clips up to GB
                      (default 10, 0 for none, all for every file). Each run refreshes the copy.
                      Capture and global shortcuts are off, and writes outside the copy are refused.`;
const DEFAULT_BUDGET_GB = 10;
const profileFiles = ["preferences.json", "preferences.json.bak", "game-catalog.json"];
const profileFolders = ["Local Storage"];

interface Paths {
   root: string;
   profile: string;
   collection: string;
   tmp: string;
}
export interface RealCopy extends Paths {
   env: Record<string, string>;
}

export function realCopyBudget(args: readonly string[]): number | null {
   const flag = args.find((arg) => arg === "--real-copy" || arg.startsWith("--real-copy="));
   if (!flag) return null;
   const value = flag.split("=")[1];
   if (value === undefined) return DEFAULT_BUDGET_GB * 1024 ** 3;
   if (value === "all") return Number.POSITIVE_INFINITY;
   return z.coerce.number().min(0).parse(value) * 1024 ** 3;
}

function realProfile(): string {
   const override = process.env["ACROCLIP_REAL_PROFILE"];
   if (override) return resolve(override);
   if (process.platform === "win32") return join(process.env["APPDATA"] ?? join(homedir(), "AppData", "Roaming"), "AcroClip");
   if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "AcroClip");
   return join(process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config"), "AcroClip");
}

const key = (path: string) => (process.platform === "linux" ? path : path.toLowerCase());
function inside(root: string, path: string): boolean {
   const rel = relative(key(resolve(root)), key(resolve(path)));
   return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

interface Source {
   path: string;
   size: number;
   mtimeMs: number;
}

async function walk(root: string, skip: (rel: string, entry: Dirent) => boolean, base = root): Promise<Map<string, Source>> {
   const files = new Map<string, Source>();
   if (!existsSync(root)) return files;
   for (const entry of await readdir(root, { withFileTypes: true })) {
      const path = join(root, entry.name);
      const rel = relative(base, path);
      if (skip(rel, entry) || entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) for (const [inner, source] of await walk(path, skip, base)) files.set(inner, source);
      else if (entry.isFile()) {
         const info = await stat(path);
         files.set(rel, { path, size: info.size, mtimeMs: info.mtimeMs });
      }
   }
   return files;
}

/** Makes `target` hold `wanted`, recopying a file when its size or time differs. Files `keep` accepts are left alone. */
async function mirror(copyRoot: string, target: string, wanted: Map<string, Source>, keep: (rel: string) => boolean) {
   const result = { copied: 0, unchanged: 0, removed: 0, skipped: [] as string[], bytes: 0 };
   for (const [rel, source] of wanted) {
      const destination = join(target, rel);
      if (!inside(copyRoot, destination)) throw new Error(`Refusing to write ${destination} outside ${copyRoot}.`);
      const current = await stat(destination).catch(() => null);
      if (current && current.size === source.size && Math.abs(current.mtimeMs - source.mtimeMs) < 2) {
         result.unchanged++;
         continue;
      }
      await mkdir(dirname(destination), { recursive: true });
      try {
         await copyFile(source.path, destination, constants.COPYFILE_FICLONE);
      } catch (error) {
         // Chromium holds some profile files open while the installed app runs.
         if (["EBUSY", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) {
            result.skipped.push(rel);
            continue;
         }
         throw error;
      }
      await utimes(destination, new Date(), new Date(source.mtimeMs));
      result.copied++;
      result.bytes += source.size;
   }
   for (const rel of (await walk(target, () => false)).keys()) {
      if (wanted.has(rel) || keep(rel)) continue;
      await rm(join(target, rel), { force: true });
      result.removed++;
   }
   return result;
}

function rewritePaths(value: unknown, swaps: readonly [string, string][]): unknown {
   if (typeof value === "string") {
      for (const [from, to] of swaps) if (isAbsolute(value) && inside(from, value)) return join(to, relative(from, value));
      return value;
   }
   if (Array.isArray(value)) return value.map((item) => rewritePaths(item, swaps));
   if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, rewritePaths(item, swaps)]));
   return value;
}

async function rewriteJson(copyRoot: string, path: string, swaps: readonly [string, string][]): Promise<void> {
   if (!existsSync(path)) return;
   if (!inside(copyRoot, path)) throw new Error(`Refusing to write ${path} outside ${copyRoot}.`);
   const text = await readFile(path, "utf8");
   await writeFile(path, JSON.stringify(rewritePaths(JSON.parse(text), swaps), null, 2));
}

const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

export async function prepareRealCopy(budget: number, root = resolve(".cache/real-copy")): Promise<RealCopy> {
   const paths: Paths = { root, profile: join(root, "profile"), collection: join(root, "collection"), tmp: join(root, "tmp") };
   const sourceProfile = realProfile();
   const preferences = z.object({ collection: z.string() }).parse(JSON.parse(await readFile(join(sourceProfile, "preferences.json"), "utf8")));
   const sourceCollection = resolve(preferences.collection);
   for (const original of [sourceProfile, sourceCollection])
      if (inside(original, root) || inside(root, original)) throw new Error(`The copy at ${root} overlaps ${original}. Run this from another folder.`);
   await mkdir(paths.tmp, { recursive: true });

   const profile = await walk(sourceProfile, (rel, entry) =>
      entry.isDirectory() ? !profileFolders.some((folder) => rel === folder || rel.startsWith(folder + sep)) : !profileFiles.includes(rel) && !rel.includes(sep)
   );
   const profileResult = await mirror(root, paths.profile, profile, (rel) => !rel.startsWith(profileFolders[0]! + sep));

   const metadata = await walk(join(sourceCollection, ".acroclip"), (rel, entry) => rel === "playback" || (entry.isFile() && rel.endsWith(".temp")));
   const videos = [...(await walk(sourceCollection, (rel) => rel === ".acroclip"))].sort(([, a], [, b]) => b.mtimeMs - a.mtimeMs);
   const wanted = new Map([...metadata].map(([rel, source]) => [join(".acroclip", rel), source]));
   let used = 0,
      left = 0;
   for (const [rel, source] of videos) {
      if (used + source.size > budget) {
         left++;
         continue;
      }
      used += source.size;
      wanted.set(rel, source);
   }
   const collectionResult = await mirror(root, paths.collection, wanted, (rel) => rel.startsWith(join(".acroclip", "playback") + sep));

   const swaps: [string, string][] = [
      [sourceCollection, paths.collection],
      [sourceProfile, paths.profile],
   ];
   for (const file of ["preferences.json", "preferences.json.bak"]) await rewriteJson(root, join(paths.profile, file), swaps);
   for (const file of ["collection.json", "collection.json.bak"]) await rewriteJson(root, join(paths.collection, ".acroclip", file), swaps);
   await writeFile(
      join(root, "source.json"),
      JSON.stringify({ refreshedAt: new Date().toISOString(), profile: sourceProfile, collection: sourceCollection, budgetBytes: budget }, null, 2)
   );

   const skipped = [...profileResult.skipped, ...collectionResult.skipped];
   console.log(
      `Real copy in ${root}: ${videos.length - left} of ${videos.length} files from ${sourceCollection} (${gb(used)}), ` +
         `${collectionResult.copied + profileResult.copied} copied, ${collectionResult.unchanged + profileResult.unchanged} unchanged, ` +
         `${collectionResult.removed + profileResult.removed} removed.${skipped.length ? ` Skipped locked: ${skipped.join(", ")}.` : ""}`
   );
   return {
      ...paths,
      env: {
         ACROCLIP_TEST: "1",
         ACROCLIP_PROFILE: paths.profile,
         ACROCLIP_REAL_COPY: root,
         ACROCLIP_REAL_COPY_ORIGINALS: [sourceProfile, sourceCollection].join(delimiter),
         TEMP: paths.tmp,
         TMP: paths.tmp,
         TMPDIR: paths.tmp,
      },
   };
}
