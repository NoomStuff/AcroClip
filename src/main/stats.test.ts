import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { statsFileName } from "../shared/stats";
import { StatsLog } from "./stats";

const at = new Date(2026, 5, 1, 12).getTime();
let root: string;
let directory: string;
let reachable: boolean;
let log: StatsLog;
beforeEach(async () => {
   root = await mkdtemp(join(tmpdir(), "acroclip-stats-"));
   directory = join(root, ".acroclip", "stats");
   await mkdir(directory, { recursive: true });
   reachable = true;
   log = new StatsLog({
      root: () => root,
      directory: () => (reachable ? Promise.resolve(directory) : Promise.reject(new Error("The drive is gone"))),
      enabled: () => true,
   });
});
afterEach(() => rm(root, { recursive: true, force: true }));
const window = (seconds: number) => log.record({ type: "window", seconds }, at);
const seconds = async () => (await log.read(root)).map((event) => (event.type === "window" ? event.seconds : event.type));

it("writes events once the folder can be written again, in order", async () => {
   reachable = false;
   window(1);
   await log.flush();
   window(2);
   expect(await readdir(directory)).toEqual([]);
   reachable = true;
   expect(await seconds()).toEqual([1, 2]);
   expect(await seconds()).toEqual([1, 2]);
});

it("loses only the line a power cut tore", async () => {
   window(1);
   await log.flush();
   const file = join(directory, statsFileName(at));
   await appendFile(file, '{"type":"window","sec');
   window(3);
   expect(await seconds()).toEqual([1, 3]);
   expect((await readFile(file, "utf8")).split("\n")).toHaveLength(4);
});

it("reads events with fields and choices from a newer version", async () => {
   const events = [
      { type: "window", seconds: 5, focused: 3 },
      { type: "capture", startedAt: at, seconds: 60, ended: "asleep" },
      { type: "from-newer-version" },
   ];
   await writeFile(join(directory, statsFileName(at)), events.map((event) => `${JSON.stringify({ ...event, v: 1, at })}\n`).join(""));
   expect(await seconds()).toEqual([5, "capture"]);
});
