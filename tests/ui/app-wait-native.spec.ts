import { windowsDevExecutable } from "../../scripts/windows-dev-identity";
import { test, expect, _electron as electron } from "@playwright/test";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defaultPreferences } from "../../src/shared/defaults";

test("capture waits for a chosen app that isn't open and records once it opens", async () => {
   test.skip(!["win32", "linux"].includes(process.platform) || process.env["ACROCLIP_NATIVE_UI"] !== "1", "Requires the native recorder");
   test.setTimeout(120_000);
   const profile = await mkdtemp(join(tmpdir(), "acroclip-app-wait-"));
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
         customWidth: 640,
         customHeight: 360,
         customFPS: 24,
      })
   );
   const title = `App wait fixture ${Date.now()}`;
   const openApp = () =>
      process.platform === "win32"
         ? spawn(resolve(".cache/native-tests/Release/acroclip-d3d-fixture.exe"), [title, "440"], {
              stdio: "ignore",
              env: { ...process.env, ACROCLIP_FIXTURE_LONG: "1" },
           })
         : spawn("ffplay", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30", "-window_title", title, "-an"], { stdio: "ignore" });
   let fixture = openApp();
   const executablePath = await windowsDevExecutable(process.cwd());
   const app = await electron.launch({
      ...(executablePath ? { executablePath } : {}),
      args: [resolve("."), "--disable-gpu-sandbox"],
      env: { ...process.env, ACROCLIP_TEST: "1", ACROCLIP_PROFILE: profile, ACROCLIP_COLLECTION: collection },
   });
   try {
      const page = await app.firstWindow();
      const sources = () => page.evaluate(() => window.acroClip.sources());
      const recorder = async () => (await page.evaluate(() => window.acroClip.state())).recorder;
      await expect.poll(async () => (await sources()).some((source) => source.name === title), { timeout: 20_000 }).toBe(true);
      const chosen = (await sources()).find((source) => source.name === title)!;
      await page.evaluate(async (sourceId) => {
         const { preferences } = await window.acroClip.state();
         await window.acroClip.savePreferences({ ...preferences, sourceId });
      }, chosen.id);
      fixture.kill();
      await expect.poll(async () => (await sources()).some((source) => source.name === title), { timeout: 20_000 }).toBe(false);
      await page.evaluate(() => window.acroClip.startRecording());
      await expect.poll(async () => (await recorder()).state, { timeout: 20_000 }).toBe("waiting");
      await expect(page.locator(".recording-page")).toContainText(`Waiting for ${chosen.applicationName}`);
      fixture = openApp();
      await expect.poll(async () => (await recorder()).availableSeconds, { timeout: 30_000 }).toBeGreaterThan(2);
      expect(await recorder()).toMatchObject({ state: "recording", sourceKind: "app" });
      await page.evaluate(() => window.acroClip.saveClip());
      await expect.poll(async () => (await page.evaluate(() => window.acroClip.state())).clips.length, { timeout: 20_000 }).toBe(1);
      const clip = (await page.evaluate(() => window.acroClip.state())).clips[0]!;
      expect(clip.source).toBe(chosen.applicationName);
      expect(clip.duration).toBeGreaterThan(1.5);
      await page.evaluate(() => window.acroClip.stopRecording());
   } finally {
      fixture.kill();
      await app.evaluate(({ app }) => app.exit(0)).catch(() => undefined);
      await app.close().catch(() => undefined);
   }
});
