import { spawn, type ChildProcess } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { removePortableLeftovers } from "./portable-leftovers";

vi.mock("original-fs", () => import("node:fs"));

const fixed = "3NwT3EMIdP0Q7zagaIRJSTn7Lla";
let temp: string;
let children: ChildProcess[];

beforeEach(async () => {
   temp = await mkdtemp(join(tmpdir(), "acroclip-leftovers-"));
   children = [];
   await unpacked("nsa1111.tmp/app");
});
afterEach(async () => {
   await Promise.all(
      children.map(
         (child) =>
            new Promise((done) => {
               child.once("exit", done);
               child.kill();
            })
      )
   );
   await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function file(path: string): Promise<void> {
   await mkdir(dirname(join(temp, path)), { recursive: true });
   await writeFile(join(temp, path), "");
}
async function unpacked(path: string): Promise<void> {
   for (const name of ["AcroClip.exe", "AcroClip-app.exe", "resources/app.asar", "resources/recorder/acroclip-recorder.exe"]) await file(`${path}/${name}`);
}
/** Runs from `program` and stands in `directory`, like a launcher or the app it started. */
async function hold(directory: string, program = process.execPath): Promise<void> {
   const child = spawn(program, ["-e", "console.log(1); setInterval(() => {}, 1000)"], { cwd: directory, stdio: ["ignore", "pipe", "ignore"] });
   children.push(child);
   await new Promise((ready) => child.stdout.once("data", ready));
}
const clean = () => removePortableLeftovers(join(temp, "nsa1111.tmp", "app", "AcroClip-app.exe"));
const left = async () => (await readdir(temp)).filter((name) => name !== "nsa1111.tmp").sort();

it("removes what the current and the older launcher left behind", async () => {
   await unpacked("nsb2222.tmp/7z-out");
   await unpacked("nsb2222.tmp/app");
   await unpacked("nsc3333.tmp/7z-out");
   await unpacked(fixed);
   expect(await clean()).toBe(3);
   expect(await readdir(temp)).toEqual(["nsa1111.tmp"]);
   expect(await readdir(join(temp, "nsa1111.tmp", "app"))).toContain("AcroClip-app.exe");
});

it("removes a folder the launcher or an earlier cleanup only got halfway through", async () => {
   await file("nsb2222.tmp/app/resources/recorder/acroclip-recorder.exe");
   await file("acroclip-leftover-nsc3333.tmp/app/vulkan-1.dll");
   expect(await clean()).toBe(2);
   expect(await left()).toEqual([]);
});

it("leaves everything it can't identify", async () => {
   await file("nsb2222.tmp/app/AttaCut-app.exe");
   await file("nsc3333.tmp/app-64.7z");
   await file("AttaCutAttaCutAttaCutAttaCu/AttaCut-app.exe");
   await unpacked("nsd4444/app");
   await unpacked("backup/nse5555.tmp/app");
   await unpacked("AcroClip");
   const before = await left();
   expect(await clean()).toBe(0);
   expect(await left()).toEqual(before);
});

it("only runs from a launcher's folder", async () => {
   await unpacked("nsb2222.tmp/app");
   expect(await removePortableLeftovers(join(temp, "AcroClip", "AcroClip-app.exe"))).toBe(0);
   expect(await left()).toEqual(["nsb2222.tmp"]);
});

it("never follows a link", async () => {
   await unpacked("elsewhere/app");
   await symlink(join(temp, "elsewhere"), join(temp, "nsb2222.tmp"), "junction");
   await mkdir(join(temp, "nsc3333.tmp"));
   await symlink(join(temp, "elsewhere", "app"), join(temp, "nsc3333.tmp", "app"), "junction");
   await unpacked("nsd4444.tmp/app");
   await symlink(join(temp, "elsewhere"), join(temp, "nsd4444.tmp", "app", "link"), "junction");
   expect(await clean()).toBe(1);
   expect(await left()).toEqual(["elsewhere", "nsb2222.tmp", "nsc3333.tmp"]);
   expect(await readdir(join(temp, "elsewhere", "app"))).toContain("AcroClip-app.exe");
});

it.runIf(process.platform === "win32")("leaves a copy that is running or still unpacking", async () => {
   await unpacked("nsb2222.tmp/app");
   await hold(join(temp, "nsb2222.tmp", "app"));
   await unpacked("nsc3333.tmp/7z-out");
   await mkdir(join(temp, "nsc3333.tmp", "app"));
   await hold(join(temp, "nsc3333.tmp", "7z-out"));
   await unpacked("nsd4444.tmp/app");
   await copyFile(process.execPath, join(temp, "nsd4444.tmp", "app", "AcroClip-app.exe"));
   await hold(tmpdir(), join(temp, "nsd4444.tmp", "app", "AcroClip-app.exe"));
   expect(await clean()).toBe(0);
   expect(await left()).toEqual(["nsb2222.tmp", "nsc3333.tmp", "nsd4444.tmp"]);
});

it.runIf(process.platform === "win32")("leaves an older launcher's files while it copies them to its fixed folder", async () => {
   await unpacked("nsb2222.tmp/7z-out");
   await mkdir(join(temp, fixed));
   await hold(join(temp, fixed));
   expect(await clean()).toBe(0);
   expect(await left()).toEqual([fixed, "nsb2222.tmp"]);
});
