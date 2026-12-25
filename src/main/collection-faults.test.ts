import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import type * as fileOperations from "node:fs/promises";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type * as mergeOperations from "./clip-merge";
import { CollectionService } from "./collection";
import type * as mediaOperations from "./media";
import type * as trimOperations from "./trim";

/** Breaks the file operation numbered `at`: a crash stops everything from there on, a full drive only fails that one. */
interface Fault {
   kind: "crash" | "full";
   at: number;
   count: number;
   crashed: boolean;
   onCrash: () => void;
   name: string;
}
const faults = vi.hoisted(() => ({ store: undefined as AsyncLocalStorage<Fault> | undefined }));
faults.store = new AsyncLocalStorage<Fault>();
// Each test repeats its operation for every file operation in it, which a busy machine stretches past the default.
vi.setConfig({ testTimeout: 60_000 });
const never = () => new Promise<never>(() => undefined);

vi.mock("node:fs/promises", async (original) => {
   const fs = await original<typeof fileOperations>();
   const failure = (code: string, text: string) => Object.assign(new Error(`${code}: ${text}`), { code });
   const breakable =
      <Args extends unknown[], Result>(name: string, real: (...args: Args) => Promise<Result>, changes: (args: Args) => boolean) =>
      async (...args: Args): Promise<Result> => {
         const fault = faults.store?.getStore();
         if (fault?.crashed) return never();
         if (fault && changes(args) && fault.count++ === fault.at) {
            fault.name = name;
            if (fault.kind === "full") throw failure("ENOSPC", "no space left on device, write");
            fault.crashed = true;
            fault.onCrash();
            return never();
         }
         return real(...args);
      };
   const always = () => true;
   const reads = () => false;
   return {
      ...fs,
      // Thousands of real flushes would starve the tests running next to these.
      open: breakable(
         "open",
         async (...args: Parameters<typeof fs.open>) => Object.assign(await fs.open(...args), { sync: () => Promise.resolve() }),
         (args) => args[1] !== "r"
      ),
      link: breakable(
         "link",
         (from: string, to: string) => (to.includes("-linkless-") ? Promise.reject(failure("EPERM", "operation not permitted, link")) : fs.link(from, to)),
         always
      ),
      rename: breakable("rename", fs.rename, always),
      rm: breakable("rm", fs.rm, always),
      copyFile: breakable("copyFile", fs.copyFile, always),
      writeFile: breakable("writeFile", fs.writeFile, always),
      mkdir: breakable("mkdir", fs.mkdir as (path: string, options?: object) => Promise<string | undefined>, always),
      stat: breakable("stat", fs.stat as (path: string) => Promise<unknown>, reads),
      lstat: breakable("lstat", fs.lstat as (path: string) => Promise<unknown>, reads),
      realpath: breakable("realpath", fs.realpath as (path: string) => Promise<string>, reads),
      readFile: breakable("readFile", fs.readFile as (path: string) => Promise<unknown>, reads),
   };
});
vi.mock("./media", async (original) => ({
   ...(await original<typeof mediaOperations>()),
   probe: async (path: string) => {
      if (!(await readFile(path, "utf8"))) throw new Error("Invalid data found when processing input");
      return { duration: 10, width: 640, height: 360, frameRate: 30, videoCodec: "h264", tracks: [] };
   },
   runMedia: (_name: string, args: string[]) => writeFile(args.at(-1)!, "thumbnail").then(() => ""),
   createThumbnail: (_source: string, output: string) => writeFile(output, "thumbnail"),
   encodeShareable: (_source: string, output: string) => writeFile(output, "shareable"),
}));
vi.mock("./trim", async (original) => ({
   ...(await original<typeof trimOperations>()),
   probeTrimSource: async (path: string) => ({ path, duration: 10, streams: [{ type: "video", frameRate: 30 }] }),
   packetsAround: async () => [],
   planTrim: (_source: unknown, start: number, end: number) => ({ kind: "cut", start, end, extended: 0 }),
   writeTrim: (_source: unknown, plan: { start: number; end: number }, output: string) => writeFile(output, `A from ${plan.start} to ${plan.end}`),
}));
vi.mock("./clip-merge", async (original) => ({
   ...(await original<typeof mergeOperations>()),
   mergeClips: (_older: string, _newer: string, output: string) => writeFile(output, "recording B and C").then(() => ({ kind: "merged", duration: 15 })),
}));

const idOf = (collection: CollectionService, name: string) => collection.clips.find((clip) => clip.name === name)!.id;
const trim =
   (start: number, end: number, mode: "copy" | "replace" = "replace") =>
   (collection: CollectionService) =>
      collection.trimClip(idOf(collection, "A"), start, end, mode);
const share = (collection: CollectionService) => collection.createShareable(idOf(collection, "A"), 5);
const jobsDone = async (collection: CollectionService) => {
   while (collection.pendingJobs.length) await collection.runner.current();
};

interface Operation {
   prepare?: (collection: CollectionService) => Promise<unknown>;
   run: (collection: CollectionService, root: string) => Promise<unknown>;
}
const operations: Record<string, Operation> = {
   rename: { prepare: share, run: (collection) => collection.edits.renameClip(idOf(collection, "A"), "Renamed") },
   move: {
      prepare: (collection) => collection.edits.createFolder("", "Folder"),
      run: (collection) => collection.edits.moveClips([idOf(collection, "A")], "Folder"),
   },
   trim: { prepare: share, run: trim(2, 6) },
   "wider trim": { prepare: trim(2, 6), run: trim(1, 8) },
   "undone trim": { prepare: trim(2, 6), run: trim(0, 10) },
   "trimmed copy": { run: trim(2, 6, "copy") },
   shareable: { run: share },
   extend: { run: (collection) => collection.mergeRecordings(idOf(collection, "B"), idOf(collection, "C"), (path) => rm(path)) },
};

async function library(prefix = "acroclip-faults-"): Promise<{ root: string; collection: CollectionService; warnings: string[] }> {
   const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
   for (const name of ["A", "B", "C"]) await writeFile(join(root, `${name}.mp4`), `recording ${name}`);
   const warnings: string[] = [];
   const collection = new CollectionService({ onWarning: (text, level) => level !== "log" && warnings.push(text) });
   await collection.open(root);
   await collection.setNotes(idOf(collection, "A"), "kept");
   return { root, collection, warnings };
}
/** What the library shows, without what differs between runs. */
async function shown(collection: CollectionService) {
   const clips = await Promise.all(
      collection.clips.map(async (clip) => ({
         path: clip.relativePath,
         footage: await readFile(clip.path, "utf8"),
         untrimmed: clip.untrimmed && (await readFile(clip.untrimmed.path, "utf8")),
         notes: clip.notes,
         shareables: clip.shareables.length,
      }))
   );
   return clips.sort((a, b) => a.path.localeCompare(b.path));
}

/** Runs the operation with a fault at every file operation it does, until one run gets through untouched. */
async function atEveryStep(
   { prepare, run }: Operation,
   kind: Fault["kind"],
   prefix: string,
   check: (state: { root: string; collection: CollectionService; before: Awaited<ReturnType<typeof shown>>; step: string; done: boolean }) => Promise<void>
): Promise<void> {
   for (let at = 0; ; at++) {
      const { root, collection } = await library(prefix);
      try {
         await prepare?.(collection);
         await jobsDone(collection);
         await collection.scan();
         const before = await shown(collection);
         const jobs = collection.jobs.length;
         const fault: Fault = { kind, at, count: 0, crashed: false, onCrash: () => undefined, name: "" };
         const crash = new Promise<void>((resolve) => (fault.onCrash = resolve));
         let refused = false;
         const work = faults.store!.run(fault, async () => {
            const result = await run(collection, root).catch(() => void (refused = true));
            await jobsDone(collection);
            refused ||= !!result && typeof result === "object" && "merged" in result && !result.merged;
         });
         await Promise.race([work, crash]);
         if (fault.count <= at) return;
         const done = !refused && collection.jobs.slice(jobs).every((job) => job.state === "complete");
         await check({ root, collection, before, step: `${fault.name}, file operation ${at}`, done });
      } finally {
         await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
   }
}
async function expectNothingLost(root: string, step: string) {
   const collection = new CollectionService();
   await collection.open(root);
   const clips = await shown(collection);
   const footage = clips.flatMap((clip) => [clip.footage, clip.untrimmed]);
   const all = footage.includes("recording B and C") ? ["recording A"] : ["recording A", "recording B", "recording C"];
   expect(footage, step).toEqual(expect.arrayContaining(all));
   expect(clips.filter((clip) => clip.notes === "kept").length, `notes after ${step}`).toBeGreaterThan(0);
   expect(
      (await readdir(root)).filter((name) => /^\.acroclip-/.test(name)),
      step
   ).toEqual([]);
}

// Files are slow enough on Windows that five of these at once hold up every other test, and there save-faults-native.spec.ts uses a real exFAT drive.
const windows = process.platform === "win32";
describe.each(windows ? ["acroclip-faults-"] : ["acroclip-faults-", "acroclip-linkless-"])("in a library at %s", { concurrent: !windows }, (prefix) => {
   it.each(Object.entries(operations))("loses nothing when AcroClip dies anywhere in a %s", (_name, operation) =>
      atEveryStep(operation, "crash", prefix, ({ root, step }) => expectNothingLost(root, step))
   );
   it.each(Object.entries(operations))("loses nothing when the drive is full anywhere in a %s, and only calls it failed when it is", (_name, operation) =>
      atEveryStep(operation, "full", prefix, async ({ root, collection, before, step, done }) => {
         expect(collection.phase, step).toBe("ready");
         const after = await shown(collection);
         if (done) expect(after, `finished in spite of ${step}`).not.toEqual(before);
         // A new trim can stand while bringing its shareable along failed.
         else if (after.every((clip) => clip.untrimmed === before.find(({ path }) => path === clip.path)?.untrimmed))
            expect(after, `failed at ${step}`).toEqual(before);
         await collection.scan();
         await expectNothingLost(root, step);
      })
   );
});

it("keeps showing clips when their info can't be stored, says so once, and stores it later", async () => {
   const { root, collection, warnings } = await library();
   const metadata = join(root, ".acroclip");
   await rename(metadata, `${metadata}-away`);
   await writeFile(metadata, "in the way");
   await writeFile(join(root, "D.mp4"), "recording D");
   await expect(collection.registerRecording(join(root, "D.mp4"), "Game")).resolves.toMatchObject({ name: "D" });
   await collection.scan();
   expect(collection.phase).toBe("ready");
   expect(warnings).toHaveLength(1);
   await rm(metadata);
   await rename(`${metadata}-away`, metadata);
   await collection.refresh();
   expect(await readFile(join(metadata, "collection.json"), "utf8")).toContain("D.mp4");
   await rm(root, { recursive: true, force: true });
});

it("uses the info on a drive that shows up after AcroClip opened its empty mount point", async () => {
   const { root, collection } = await library();
   await collection.createCategory("Favorites");
   await rename(root, `${root}-drive`);
   await mkdir(root);
   const early = new CollectionService();
   await early.open(root);
   expect(early.clips).toEqual([]);
   await rm(root, { recursive: true });
   await rename(`${root}-drive`, root);
   await expect(early.createCategory("Too early")).rejects.toThrow("changed");
   await early.refresh();
   expect(early.categories.map(({ name }) => name)).toEqual(["Favorites"]);
   expect(early.clips.find(({ name }) => name === "A")?.notes).toBe("kept");
   await rm(root, { recursive: true, force: true });
});

it("adds interrupted saves that play, and leaves the rest alone", async () => {
   const { root, collection } = await library();
   const long = new Date(Date.now() - 60_000);
   const left = { "A.mp4.saving.mp4": "newer A", "New.mkv.saving.mkv": "new", "Broken.mp4.saving.mp4": "", "Saving.mkv.saving.mkv": "queued" };
   for (const [name, text] of Object.entries(left)) {
      await writeFile(join(root, name), text);
      await utimes(join(root, name), long, long);
   }
   await writeFile(join(root, "Fresh.mkv.saving.mkv"), "still being written");
   expect((await collection.finishInterruptedSaves([join(root, "Saving.mkv")])).sort()).toEqual(["A (2).mp4", "New.mkv"]);
   expect(collection.clips.map(({ name }) => name).sort()).toEqual(["A", "A (2)", "B", "C", "New"]);
   expect(await readFile(join(root, "A.mp4"), "utf8")).toBe("recording A");
   for (const name of ["Broken.mp4.saving.mp4", "Saving.mkv.saving.mkv", "Fresh.mkv.saving.mkv"]) expect(existsSync(join(root, name))).toBe(true);
   await rm(root, { recursive: true, force: true });
});
