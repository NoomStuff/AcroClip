import { constants, existsSync, type Dirent } from "node:fs";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, open, readdir, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";

export const realCopyHelp = `--real-copy[=GB|all]  Run on a copy of your real AcroClip data in .cache/real-copy: the profile,
                      the collection's .acroclip and every clip. Clips up to GB (default 10, all for
                      every file) play; the newest of each game come first. The rest are placeholders
                      that list, tag and count like the real clip but don't play. Each run refreshes
                      the copy. Capture and global shortcuts are off, and writes outside the copy are refused.`;
const DEFAULT_BUDGET_GB = 10;
const profileFiles = ["preferences.json", "preferences.json.bak", "game-catalog.json", "install.json"];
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
interface Wanted extends Source {
   stub?: boolean;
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

const STUB_EDGE = 256 * 1024;
const isoMedia = new Set([".mp4", ".mov", ".m4v"]);

/** Byte ranges of the top-level `moov` box, which holds an MP4's index wherever the recorder put it. */
async function indexRanges(path: string, size: number): Promise<Array<[number, number]>> {
   if (!isoMedia.has(extname(path).toLowerCase())) return [];
   const file = await open(path, "r");
   try {
      const header = Buffer.alloc(16);
      for (let position = 0; position + 8 <= size;) {
         await file.read(header, 0, 16, position);
         let length = header.readUInt32BE(0);
         if (length === 1) length = Number(header.readBigUInt64BE(8));
         else if (length === 0) length = size - position;
         if (length < 8) return [];
         if (header.toString("latin1", 4, 8) === "moov") return [[position, Math.min(size, position + length)]];
         position += length;
      }
      return [];
   } finally {
      await file.close();
   }
}

/** Throws unless `path` stays in the copy once links and junctions along it are followed, so a linked folder can't lead to an original. */
async function assertInCopy(copyRoot: string, path: string): Promise<void> {
   let existing = path;
   const rest: string[] = [];
   while (!existsSync(existing) && dirname(existing) !== existing) {
      rest.unshift(basename(existing));
      existing = dirname(existing);
   }
   const resolved = join(await realpath(existing), ...rest);
   if (!inside(await realpath(copyRoot), resolved)) throw new Error(`Refusing to write ${path}: it leads to ${resolved}, outside ${copyRoot}.`);
}

/**
 * A placeholder with the clip's size, its first and last bytes and its MP4 index, and nothing between. The library
 * identifies a clip by exactly those bytes, so the placeholder keeps its thumbnail, tags and stats; it just won't play.
 */
async function writeStub(source: Source, destination: string): Promise<void> {
   const ranges: Array<[number, number]> = [
      [0, Math.min(source.size, STUB_EDGE)],
      [Math.max(0, source.size - STUB_EDGE), source.size],
      ...(await indexRanges(source.path, source.size)),
   ];
   await writeFile(destination, "");
   if (process.platform === "win32") spawnSync("fsutil", ["sparse", "setflag", destination], { stdio: "ignore", windowsHide: true });
   const [input, output] = await Promise.all([open(source.path, "r"), open(destination, "r+")]);
   try {
      await output.truncate(source.size);
      for (const [from, to] of ranges) {
         const bytes = Buffer.alloc(to - from);
         await input.read(bytes, 0, bytes.length, from);
         await output.write(bytes, 0, bytes.length, from);
      }
   } finally {
      await Promise.all([input.close(), output.close()]);
   }
}

/**
 * Makes `target` hold `wanted`, rewriting a file when its size, time or kind differs. `stubs` names the files that were
 * placeholders last time, so a clip that comes into the budget gets its real bytes. Files `keep` accepts are left alone.
 */
async function mirror(copyRoot: string, target: string, wanted: Map<string, Wanted>, keep: (rel: string) => boolean, stubs = new Set<string>()) {
   const result = { copied: 0, stubbed: 0, unchanged: 0, removed: 0, skipped: [] as string[] };
   for (const [rel, source] of wanted) {
      const destination = join(target, rel);
      await assertInCopy(copyRoot, destination);
      const current = await stat(destination).catch(() => null);
      // A hard link would share its bytes with another file, maybe an original, so it gets replaced by a real copy.
      if (current && current.nlink <= 1 && current.size === source.size && Math.abs(current.mtimeMs - source.mtimeMs) < 2 && stubs.has(rel) === !!source.stub) {
         result.unchanged++;
         continue;
      }
      await mkdir(dirname(destination), { recursive: true });
      await rm(destination, { force: true });
      try {
         if (source.stub) await writeStub(source, destination);
         else await copyFile(source.path, destination, constants.COPYFILE_FICLONE);
      } catch (error) {
         // Chromium holds some profile files open while the installed app runs.
         if (["EBUSY", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) {
            result.skipped.push(rel);
            continue;
         }
         throw error;
      }
      await utimes(destination, new Date(), new Date(source.mtimeMs));
      if (source.stub) result.stubbed++;
      else result.copied++;
   }
   for (const rel of (await walk(target, () => false)).keys()) {
      if (wanted.has(rel) || keep(rel)) continue;
      await assertInCopy(copyRoot, join(target, rel));
      await rm(join(target, rel), { force: true });
      result.removed++;
   }
   return result;
}

/** The newest clips that fit the budget, taken a game folder at a time so every game gets some. */
export function pickWithinBudget(files: ReadonlyMap<string, Source>, budget: number): Set<string> {
   const folders = new Map<string, Array<[string, Source]>>();
   for (const entry of [...files].sort(([, a], [, b]) => b.mtimeMs - a.mtimeMs)) {
      const folder = entry[0].includes(sep) ? entry[0].split(sep)[0]! : "";
      folders.set(folder, [...(folders.get(folder) ?? []), entry]);
   }
   const picked = new Set<string>();
   let used = 0;
   for (let round = 0, more = true; more; round++) {
      more = false;
      for (const queue of folders.values()) {
         const entry = queue[round];
         if (!entry) continue;
         more = true;
         if (used + entry[1].size > budget) continue;
         used += entry[1].size;
         picked.add(entry[0]);
      }
   }
   return picked;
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
   await assertInCopy(copyRoot, path);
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
   const videos = await walk(sourceCollection, (rel) => rel === ".acroclip");
   const playable = pickWithinBudget(videos, budget);
   const wanted = new Map<string, Wanted>([...metadata].map(([rel, source]) => [join(".acroclip", rel), source]));
   for (const [rel, source] of videos) wanted.set(rel, playable.has(rel) ? source : { ...source, stub: true });
   const stubsFile = join(root, "placeholders.json");
   const stubs = new Set(existsSync(stubsFile) ? z.array(z.string()).parse(JSON.parse(await readFile(stubsFile, "utf8"))) : []);
   const collectionResult = await mirror(root, paths.collection, wanted, (rel) => rel.startsWith(join(".acroclip", "playback") + sep), stubs);
   await writeFile(stubsFile, JSON.stringify([...videos.keys()].filter((rel) => !playable.has(rel))));
   const used = [...playable].reduce((sum, rel) => sum + videos.get(rel)!.size, 0);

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
      `Real copy in ${root}: all ${videos.size} files from ${sourceCollection}, ${playable.size} playable (${gb(used)}) and the rest as placeholders. ` +
         `${collectionResult.copied + profileResult.copied} copied, ${collectionResult.stubbed} placeholders written, ${collectionResult.unchanged + profileResult.unchanged} unchanged, ` +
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
