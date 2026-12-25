import { test, expect, _electron as electron, type ElectronApplication, type Page } from "@playwright/test";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, statfs, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defaultPreferences } from "../../src/shared/defaults";
import type { Clip } from "../../src/shared/types";
import { mediaTool } from "./media-tool";

// Attaches, fills, formats and unplugs a private drive, so it only runs on a disposable machine.
test.skip(
   process.platform !== "win32" || process.env["ACROCLIP_NATIVE_UI"] !== "1" || process.env["ACROCLIP_ISOLATED_TEST_RUNNER"] !== "github-hosted",
   "Requires a disposable Windows machine"
);

const drive = "T:";
const root = `${drive}\\Clips`;
const seconds = 8;
const run = (command: string, args: string[]): string => execFileSync(command, args, { encoding: "utf8", windowsHide: true });
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
let folder = "";
let disk = "";
let noise: ReturnType<typeof spawn> | undefined;

async function diskpart(...lines: string[]): Promise<void> {
   const script = join(folder, "diskpart.txt");
   await writeFile(script, lines.join("\r\n"));
   console.log(run("diskpart.exe", ["/s", script]).trim().split(/\r?\n/).filter(Boolean).slice(-2).join(" "));
}
const powershell = (script: string): string =>
   run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference = 'Stop'; ${script}`]).trim();
/** Takes the drive away like a pulled cable, whatever still has it open. Returns the number to bring it back with. */
const unplug = (): string => powershell("$disk = Get-Partition -DriveLetter T | Get-Disk; Set-Disk -Number $disk.Number -IsOffline $true; $disk.Number");
const plugIn = (number: string): string => powershell(`Set-Disk -Number ${number} -IsOffline $false; Set-Disk -Number ${number} -IsReadOnly $false`);
const free = async (): Promise<number> => {
   const space = await statfs(`${drive}\\`);
   return space.bavail * space.bsize;
};
/** Leaves about `bytes` free. Filling takes a few rounds, since the files themselves need some room too. */
async function fill(bytes: number): Promise<void> {
   for (let round = 0; round < 12; round++) {
      const spare = (await free()) - bytes;
      if (spare < 4096) break;
      try {
         run("fsutil.exe", ["file", "createnew", `${drive}\\filler-${Date.now()}-${round}.bin`, String(Math.floor(spare / 4096) * 4096)]);
      } catch {
         run("fsutil.exe", ["file", "createnew", `${drive}\\filler-${Date.now()}-${round}b.bin`, String(Math.max(4096, Math.floor(spare / 8192) * 4096))]);
      }
   }
}
async function empty(): Promise<void> {
   for (const name of await readdir(`${drive}\\`)) if (name.startsWith("filler-")) await rm(`${drive}\\${name}`, { force: true });
}
const videos = async (): Promise<string[]> =>
   (await readdir(root, { recursive: true })).filter((name) => name.endsWith(".mp4") && !name.startsWith(".acroclip")).sort();
const duration = (path: string): number => {
   run(mediaTool("ffmpeg"), ["-v", "error", "-xerror", "-i", path, "-f", "null", "-"]);
   return Number(run(mediaTool("ffprobe"), ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path]));
};

interface Running {
   app: ElectronApplication;
   page: Page;
   profile: string;
   clips: () => Promise<Clip[]>;
   log: () => Promise<string>;
   capture: () => Promise<void>;
   /** Saves a clip and waits until AcroClip finished or reported it. Returns what the app logged. */
   save: () => Promise<string>;
   close: () => Promise<void>;
}
async function launch(profile: string, clipSeconds = seconds): Promise<Running> {
   if (!existsSync(join(profile, "preferences.json"))) {
      await mkdir(profile, { recursive: true });
      await writeFile(
         join(profile, "preferences.json"),
         JSON.stringify({
            ...defaultPreferences,
            allowSoftwareEncoder: true,
            audioSourcesVersion: undefined,
            audioSources: [],
            collection: root,
            setupComplete: true,
            autoRecord: false,
            captureAudio: false,
            quality: "custom",
            customWidth: 640,
            customHeight: 360,
            customFPS: 24,
            customCQ: 16,
            clipSeconds,
            shortcut: "Control+Alt+Shift+F2",
         })
      );
   }
   const app = await electron.launch({ args: [resolve("."), "--disable-gpu-sandbox"], env: { ...process.env, ACROCLIP_TEST: "1", ACROCLIP_PROFILE: profile } });
   const page = await app.firstWindow();
   const state = () => page.evaluate(() => window.acroClip.state());
   const log = () => readFile(join(profile, "logs", "app.log"), "utf8").catch(() => "");
   await expect.poll(async () => (await state()).collectionStatus.phase, { timeout: 30_000 }).toMatch(/ready|error/);
   return {
      app,
      page,
      profile,
      log,
      clips: async () => (await state()).clips,
      capture: async () => {
         const source = (await page.evaluate(() => window.acroClip.sources())).find((item) => item.kind === "screen")!;
         await page.evaluate(async (id) => {
            const current = await window.acroClip.state();
            await window.acroClip.savePreferences({ ...current.preferences, sourceKind: "screen", sourceId: id });
            await window.acroClip.startRecording();
         }, source.id);
         await expect.poll(async () => (await state()).recorder.availableSeconds, { timeout: 60_000 }).toBeGreaterThan(clipSeconds - 1);
      },
      save: async () => {
         const before = (await log()).length;
         const outcome = await page.evaluate(() =>
            window.acroClip.saveClip().then(
               () => "",
               (error: unknown) => String(error)
            )
         );
         await expect.poll(async () => (await state()).recorder.pendingSaves, { timeout: 60_000 }).toBe(0);
         await pause(1500);
         return `${outcome}\n${(await log()).slice(before)}`;
      },
      close: async () => {
         await page.evaluate(() => window.acroClip.stopRecording()).catch(() => undefined);
         await app.close();
      },
   };
}

test.beforeAll(async () => {
   test.setTimeout(120_000);
   folder = await mkdtemp(join(tmpdir(), "acroclip-save-faults-"));
   disk = join(folder, "drive.vhdx");
   await diskpart(
      `create vdisk file="${disk}" maximum=900 type=expandable`,
      `select vdisk file="${disk}"`,
      "attach vdisk",
      "create partition primary",
      "format fs=ntfs quick",
      "assign letter=T"
   );
   await expect.poll(() => existsSync(`${drive}\\`), { timeout: 20_000 }).toBe(true);
   const script = join(folder, "noise.ps1");
   await writeFile(
      script,
      `Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$random = New-Object System.Random 7
$frames = 0..9 | ForEach-Object {
   $bitmap = New-Object System.Drawing.Bitmap 480, 270, ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
   $data = $bitmap.LockBits((New-Object System.Drawing.Rectangle 0, 0, 480, 270), 'WriteOnly', $bitmap.PixelFormat)
   $bytes = New-Object byte[] ($data.Stride * 270)
   $random.NextBytes($bytes)
   [System.Runtime.InteropServices.Marshal]::Copy($bytes, 0, $data.Scan0, $bytes.Length)
   $bitmap.UnlockBits($data)
   $bitmap
}
$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = 'None'
$form.WindowState = 'Maximized'
$form.TopMost = $true
$form.BackgroundImageLayout = 'Stretch'
$form.GetType().GetProperty('DoubleBuffered', [System.Reflection.BindingFlags]'NonPublic,Instance').SetValue($form, $true)
$script:index = 0
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 40
$timer.Add_Tick({ $script:index = ($script:index + 1) % 10; $form.BackgroundImage = $frames[$script:index] })
$timer.Start()
[System.Windows.Forms.Application]::Run($form)`
   );
   noise = spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", script], { windowsHide: true, stdio: "ignore" });
   await pause(4000);
});
// Every test starts with an empty collection.
test.beforeEach(() => rm(root, { recursive: true, force: true }));
test.afterAll(async () => {
   noise?.kill();
   if (disk) await diskpart(`select vdisk file="${disk}"`, "detach vdisk").catch(() => undefined);
});

test("a drive that fills during a save never leaves a clip that passes for whole", async () => {
   test.setTimeout(300_000);
   const running = await launch(join(folder, "full"));
   try {
      await running.capture();
      const first = await running.save();
      expect(await running.clips()).toHaveLength(1);
      const whole = (await running.clips())[0]!;
      const size = (await stat(whole.path)).size;
      expect(duration(whole.path)).toBeGreaterThan(seconds - 1.5);
      console.log("whole clip", size, first.match(/save: ready after.*/)?.[0]);
      expect(size).toBeGreaterThan(1_500_000);
      const before = await videos();
      for (const share of [0, 0.1, 0.4, 0.7]) {
         await fill(size * share);
         console.log("share", share, "free", await free());
         const said = await running.save();
         console.log(said.trim());
         await empty();
         expect.soft(await videos(), `A save with ${share} of its room left a file`).toEqual(before);
         expect.soft(said).toMatch(/drive is full/i);
         expect((await running.page.evaluate(() => window.acroClip.state())).recorder.state).toBe("recording");
      }
      for (let count = 0; count < 2; count++) {
         const said = await running.save();
         console.log(said.match(/save: ready after.*/)?.[0]);
      }
      for (const name of await videos()) {
         const length = await Promise.resolve()
            .then(() => duration(join(root, name)))
            .catch((error: unknown) => String(error).slice(0, 200));
         console.log(name, length);
         expect.soft(length, `${name} doesn't play whole`).toBeGreaterThan(seconds - 1.5);
      }
   } finally {
      await running.close();
   }
});

test("undoing a trim on a full drive never loses the untrimmed recording", async () => {
   test.setTimeout(400_000);
   const profile = join(folder, "undone");
   let running = await launch(profile);
   try {
      await running.capture();
      console.log((await running.save()).trim());
      const { id, name } = (await running.clips())[0]!;
      const clip = async () => (await running.clips()).find((item) => item.id === id || item.name === name)!;
      const full = (await clip()).duration;
      // Long notes keep the collection's info from fitting inside NTFS's own file table.
      await running.page.evaluate((target) => window.acroClip.setNotes(target, "note ".repeat(400)), id);
      const trim = (start: number, end: number) =>
         running.page.evaluate(
            ({ target, start, end }) =>
               window.acroClip.trimClip(target, start, end, "replace").then(
                  (result) => JSON.stringify(result),
                  (error: unknown) => String(error)
               ),
            { target: id, start, end }
         );
      let failures = 0;
      for (const clusters of [0, 1, 2, 8]) {
         if (!(await clip()).untrimmed) console.log("trimmed", await trim(2, 5));
         const kept = (await clip()).untrimmed!;
         expect(kept).toBeDefined();
         await fill(clusters * 4096);
         const left = await free();
         const outcome = await trim(0, kept.duration);
         await empty();
         await running.close();
         running = await launch(profile);
         const now = await clip();
         console.log("clusters", clusters, "free", left, outcome, "->", now.duration, now.untrimmed ? "still trimmed" : "whole");
         if (now.untrimmed) {
            failures++;
            expect(duration(now.untrimmed.path)).toBeCloseTo(full, 0);
         } else expect(duration(now.path)).toBeCloseTo(full, 0);
      }
      expect(failures).toBeGreaterThan(0);
      if ((await clip()).untrimmed) await trim(0, full);
      expect(duration((await clip()).path)).toBeCloseTo(full, 0);
   } finally {
      await empty();
      await running.close();
   }
});

test("a recorder killed during a save leaves the part that plays", async () => {
   test.setTimeout(400_000);
   const running = await launch(join(folder, "killed"), 40);
   try {
      const parent = await running.app.evaluate(() => process.pid);
      await running.capture();
      const recorder = Number(powershell(`(Get-CimInstance Win32_Process -Filter "Name = 'acroclip-recorder.exe' AND ParentProcessId = ${parent}").ProcessId`));
      expect(recorder).toBeGreaterThan(0);
      const saving = running.page.evaluate(() => window.acroClip.saveClip().catch(() => undefined));
      const started = async () => {
         const partial = (await videos()).find((name) => name.includes(".saving."));
         return !!partial && (await stat(join(root, partial)).catch(() => ({ size: 0 }))).size > 1_000_000;
      };
      while (!(await started())) expect(await running.clips(), "The save finished before the recorder could be killed").toHaveLength(0);
      process.kill(recorder);
      await saving;
      await expect.poll(running.log, { timeout: 40_000 }).toContain("Recovered an interrupted clip");
      expect(await running.log()).toContain("The clip that was saving may be lost or cut short");
      const [clip, ...others] = await running.clips();
      expect(others).toEqual([]);
      expect(await videos()).toHaveLength(1);
      expect(duration(clip!.path)).toBeGreaterThan(0.5);
   } finally {
      await running.close();
   }
});

test("a drive unplugged while capturing is named, and comes back with its info", async () => {
   test.setTimeout(240_000);
   const running = await launch(join(folder, "unplugged"));
   try {
      await running.capture();
      console.log((await running.save()).trim());
      const { id } = (await running.clips())[0]!;
      const count = (await running.clips()).length;
      await running.page.evaluate((target) => window.acroClip.setNotes(target, "Kept through an unplugged drive"), id);
      await pause(2000);
      const number = unplug();
      expect(existsSync(`${drive}\\`)).toBe(false);
      const said = await running.save();
      console.log(said.trim());
      expect.soft(said).toContain("The collection folder is missing");
      plugIn(number);
      await expect.poll(() => existsSync(root), { timeout: 20_000 }).toBe(true);
      await running.page.evaluate(() => window.acroClip.refresh()).catch(() => undefined);
      await expect.poll(async () => (await running.clips()).length, { timeout: 30_000 }).toBe(count);
      expect((await running.clips()).find((clip) => clip.id === id)?.notes).toBe("Kept through an unplugged drive");
      const again = await running.save();
      console.log(again.trim());
      expect(await running.clips()).toHaveLength(count + 1);
   } finally {
      await running.close();
   }
});

test("saves, renames, moves and trims work on exFAT", async () => {
   test.setTimeout(240_000);
   console.log(
      run("cmd.exe", ["/c", `format ${drive} /FS:exFAT /Q /Y /X`])
         .trim()
         .split(/\r?\n/)
         .at(-1)
   );
   const profile = join(folder, "exfat");
   let running = await launch(profile);
   try {
      await running.capture();
      const said = await running.save();
      console.log(said.trim());
      const { id } = (await running.clips())[0]!;
      const clip = async () => (await running.clips()).find((item) => item.id === id)!;
      const full = duration((await clip()).path);
      expect(full).toBeGreaterThan(seconds - 1.5);
      await running.page.evaluate((target) => window.acroClip.renameClip(target, "Renamed"), id);
      const moved = await running.page.evaluate(() => window.acroClip.createFolder("", "Moved"));
      await running.page.evaluate(({ target, moved }) => window.acroClip.moveClips([target], moved), { target: id, moved });
      await running.page.evaluate((target) => window.acroClip.trimClip(target, 2, 5, "replace"), id);
      expect((await clip()).path).toContain("Moved\\Renamed.mp4");
      expect(duration((await clip()).path)).toBeLessThan(full - 1);
      await running.close();
      running = await launch(profile);
      expect((await clip()).untrimmed).toBeDefined();
      await running.page.evaluate(({ target, full }) => window.acroClip.trimClip(target, 0, full, "replace"), {
         target: id,
         full: (await clip()).untrimmed!.duration,
      });
      expect(duration((await clip()).path)).toBeCloseTo(full, 0);
      expect(await videos()).toEqual(["Moved\\Renamed.mp4"]);
   } finally {
      await running.close();
   }
});
