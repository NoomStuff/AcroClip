import { windowsDevExecutable } from "../../scripts/windows-dev-identity";
import { test, expect, _electron as electron, type Page } from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defaultPreferences } from "../../src/shared/defaults";

test.skip(!["win32", "linux"].includes(process.platform) || process.env["ACROCLIP_NATIVE_UI"] !== "1", "Requires the native recorder");
test.setTimeout(120_000);

const openGame = (title: string): ChildProcess =>
   process.platform === "win32"
      ? spawn(resolve(".cache/native-tests/Release/acroclip-d3d-fixture.exe"), [title, "440"], {
           stdio: "ignore",
           env: { ...process.env, ACROCLIP_FIXTURE_LONG: "1" },
        })
      : spawn("ffplay", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30", "-window_title", title, "-an"], { stdio: "ignore" });

function resizeWindow(sourceId: string, width: number, height: number): void {
   const handle = sourceId.split(":")[1]!;
   if (process.platform === "win32") {
      const script = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class GameWindow { [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int height, uint flags); }'; if (-not [GameWindow]::SetWindowPos([IntPtr]::new(${handle}), [IntPtr]::Zero, 0, 0, ${width}, ${height}, 22)) { exit 1 }`;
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
         clipSeconds: 5,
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

test("a game that opens in a small window is recorded at its full size once it grows", async () => {
   await withChosenGame(async ({ page, id }) => {
      await page.evaluate(() => window.acroClip.startRecording());
      const small = await saveClip(page);
      resizeWindow(id, 1000, 600);
      await expect.poll(async () => (await state(page)).recorder.availableSeconds, { timeout: 20_000, intervals: [200] }).toBeLessThan(2);
      const grown = await saveClip(page);
      expect(grown.width).toBeGreaterThan(small.width * 1.3);
      expect(grown.height).toBeGreaterThan(small.height * 1.3);
      resizeWindow(id, 640, 400);
      await page.waitForTimeout(4000);
      expect(await saveClip(page)).toMatchObject({ width: grown.width, height: grown.height });
   });
});
