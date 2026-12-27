import { windowsDevExecutable } from "../../scripts/windows-dev-identity";
import { test, expect, _electron as electron, type Page } from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defaultPreferences } from "../../src/shared/defaults";

test.skip(!["win32", "linux"].includes(process.platform) || process.env["ACROCLIP_NATIVE_UI"] !== "1", "Requires the native recorder");
test.setTimeout(120_000);
const clipSeconds = 15;

const openGame = (title: string): ChildProcess =>
   process.platform === "win32"
      ? spawn(resolve(".cache/native-tests/Release/acroclip-d3d-fixture.exe"), [title, "440"], {
           stdio: "ignore",
           env: { ...process.env, ACROCLIP_FIXTURE_LONG: "1" },
        })
      : spawn("ffplay", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30", "-window_title", title, "-an"], { stdio: "ignore" });

function resizeWindow(sourceId: string, size: { width: number; height: number } | "fullscreen"): void {
   const handle = sourceId.split(":")[1]!;
   const { width, height } = size === "fullscreen" ? { width: "[GameWindow]::GetSystemMetrics(0)", height: "[GameWindow]::GetSystemMetrics(1)" } : size;
   if (process.platform === "win32") {
      const script = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class GameWindow { [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int height, uint flags); [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index); }'; if (-not [GameWindow]::SetWindowPos([IntPtr]::new(${handle}), [IntPtr]::Zero, 0, 0, ${width}, ${height}, 20)) { exit 1 }`;
      execFileSync("powershell.exe", ["-NoProfile", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true });
   } else {
      const script = `import ctypes; x = ctypes.CDLL("libX11.so.6"); x.XOpenDisplay.restype = ctypes.c_void_p; d = ctypes.c_void_p(x.XOpenDisplay(None)); x.XResizeWindow(d, ctypes.c_ulong(${handle}), ${width}, ${height}); x.XSync(d, 0)`;
      execFileSync("python3", ["-c", script]);
   }
}

async function withChosenGame(run: (game: { page: Page; title: string; id: string; name: string; process: ChildProcess }) => Promise<void>): Promise<void> {
   const profile = await mkdtemp(join(tmpdir(), "acroclip-app-source-"));
   const collection = join(profile, "clips");
   await mkdir(collection);
   await writeFile(
      join(profile, "preferences.json"),
      JSON.stringify({
         ...defaultPreferences,
         collection,
         setupComplete: true,
         autoRecord: false,
         sourceKind: "app",
         shortcut: "Control+Alt+Shift+F6",
         shortcuts: { ...defaultPreferences.shortcuts, toggleRecording: "" },
         allowSoftwareEncoder: process.env["ACROCLIP_NATIVE_TEST_SOFTWARE"] === "1",
         clipSeconds,
         quality: "custom",
         customFPS: 24,
      })
   );
   const title = `Game window fixture ${Date.now()}`;
   const game = openGame(title);
   const executablePath = await windowsDevExecutable(process.cwd());
   const app = await electron.launch({
      ...(executablePath ? { executablePath } : {}),
      args: [resolve("."), "--disable-gpu-sandbox"],
      env: { ...process.env, ACROCLIP_TEST: "1", ACROCLIP_PROFILE: profile, ACROCLIP_COLLECTION: collection },
   });
   try {
      const page = await app.firstWindow();
      await expect.poll(async () => !!(await findGame(page, title)), { timeout: 20_000 }).toBe(true);
      const { id, applicationName } = (await findGame(page, title))!;
      await page.evaluate(async (sourceId) => {
         const { preferences } = await window.acroClip.state();
         await window.acroClip.savePreferences({ ...preferences, sourceId });
      }, id);
      await run({ page, title, id, name: applicationName!, process: game });
      await page.evaluate(() => window.acroClip.stopRecording());
   } finally {
      game.kill();
      await app.evaluate(({ app }) => app.exit(0)).catch(() => undefined);
      await app.close().catch(() => undefined);
   }
}
const findGame = async (page: Page, title: string) => (await page.evaluate(() => window.acroClip.sources())).find((source) => source.name === title);
const state = (page: Page) => page.evaluate(() => window.acroClip.state());
async function saveClip(page: Page) {
   const { length } = (await state(page)).clips;
   await expect.poll(async () => (await state(page)).recorder.availableSeconds, { timeout: 30_000 }).toBeGreaterThan(2);
   await page.evaluate(() => window.acroClip.saveClip());
   await expect.poll(async () => (await state(page)).clips.length, { timeout: 20_000 }).toBe(length + 1);
   return (await state(page)).clips[0]!;
}

test("capture waits for a chosen game that isn't open and records once it opens", async () => {
   await withChosenGame(async ({ page, title, name, process: opened }) => {
      opened.kill();
      await expect.poll(async () => !!(await findGame(page, title)), { timeout: 20_000 }).toBe(false);
      await page.evaluate(() => window.acroClip.startRecording());
      await expect.poll(async () => (await state(page)).recorder.state, { timeout: 20_000 }).toBe("waiting");
      await expect(page.locator(".recording-page")).toContainText(`Waiting for ${name}`);
      const reopened = openGame(title);
      try {
         const clip = await saveClip(page);
         expect(clip.source).toBe(name);
         expect(clip.duration).toBeGreaterThan(1.5);
      } finally {
         reopened.kill();
      }
   });
});

test("a game that grows is recorded at its full size, and one clip holds the footage from both sizes", async () => {
   await withChosenGame(async ({ page, id }) => {
      await page.evaluate(() => window.acroClip.startRecording());
      const small = await saveClip(page);
      resizeWindow(id, { width: 1000, height: 600 });
      // Size checks a second apart find the switch three to five seconds later, and a part needs a second of its own.
      await page.waitForTimeout(8000);
      await page.evaluate(() => window.acroClip.saveClip());
      await expect.poll(async () => (await state(page)).clips.length, { timeout: 20_000 }).toBeGreaterThan(1);
      // Both parts are in the library until they're joined.
      await expect.poll(async () => (await state(page)).clips[0]!.duration, { timeout: 40_000 }).toBeGreaterThan(small.duration + 5);
      await expect.poll(async () => (await state(page)).clips.length, { timeout: 20_000 }).toBe(2);
      const grown = (await state(page)).clips[0]!;
      expect(grown.source).toBe(small.source);
      expect(grown.width).toBeGreaterThan(small.width * 1.3);
      expect(grown.height).toBeGreaterThan(small.height * 1.3);
      // Only the time the encoder took to start again is missing. The software encoder still holds about a second of frames when it stops.
      const played = small.duration + (grown.createdAt - small.createdAt) / 1000;
      expect(grown.duration).toBeGreaterThan(Math.min(clipSeconds, played) - 1.8);
      resizeWindow(id, { width: 640, height: 400 });
      await page.waitForTimeout(4000);
      // The footage from before is still within the clip length, but it's already in a clip.
      expect(await saveClip(page)).toMatchObject({ width: grown.width, height: grown.height });
   });
});

test("a game that goes fullscreen keeps the footage from before its capture method changed", async () => {
   test.skip(process.platform !== "win32", "Only Windows changes the capture method for a fullscreen app");
   await withChosenGame(async ({ page, id }) => {
      await page.evaluate(() => window.acroClip.startRecording());
      const available = async () => (await state(page)).recorder.availableSeconds;
      await expect.poll(available, { timeout: 30_000 }).toBeGreaterThan(5);
      const before = await available();
      resizeWindow(id, "fullscreen");
      await page.waitForTimeout(5000);
      await expect.poll(async () => (await state(page)).recorder.state, { timeout: 20_000 }).toBe("recording");
      await page.waitForTimeout(1500);
      await page.evaluate(() => window.acroClip.saveClip());
      await expect.poll(async () => (await state(page)).recorder.pendingSaves + (await state(page)).savingClips.length, { timeout: 20_000 }).toBe(0);
      const { clips } = await state(page);
      const footage = clips.map(({ name, width, height, duration }) => ({ name, width, height, duration }));
      expect(
         clips.reduce((total, { duration }) => total + duration, 0),
         JSON.stringify(footage)
      ).toBeGreaterThan(before + 1);
      await expect.poll(async () => (await state(page)).clips.length, { timeout: 40_000 }).toBe(1);
   });
});
