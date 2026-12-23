import { test, expect, _electron as electron } from "@playwright/test";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { defaultPreferences } from "../../src/shared/defaults";

const powershell = (script: string): string =>
   execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true }).trim();
const recorders = (parent: number): number[] =>
   powershell(`Get-CimInstance Win32_Process -Filter "Name = 'acroclip-recorder.exe' AND ParentProcessId = ${parent}" | ForEach-Object { $_.ProcessId }`)
      .split(/\s+/)
      .filter(Boolean)
      .map(Number);
const freeze = (pid: number): string =>
   powershell(`$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class Freeze { [DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr process); }'
if ([Freeze]::NtSuspendProcess([System.Diagnostics.Process]::GetProcessById(${pid}).Handle) -ne 0) { throw 'The recorder could not be suspended' }`);

test("a frozen recorder is stopped and reported, and capture can save clips again", async () => {
   test.skip(process.platform !== "win32" || process.env["ACROCLIP_NATIVE_UI"] !== "1", "Requires real Windows recording");
   test.setTimeout(150000);
   const profile = await mkdtemp(join(tmpdir(), "acroclip-recorder-hang-")),
      collection = join(profile, "clips");
   await mkdir(collection);
   await writeFile(
      join(profile, "preferences.json"),
      JSON.stringify({
         ...defaultPreferences,
         allowSoftwareEncoder: process.env["ACROCLIP_NATIVE_TEST_SOFTWARE"] === "1",
         audioSourcesVersion: undefined,
         audioSources: [],
         collection,
         setupComplete: true,
         sourceKind: "screen",
         captureAudio: false,
         quality: "custom",
         customFPS: 30,
         clipSeconds: 5,
         shortcut: "Control+Alt+Shift+F1",
      })
   );
   const app = await electron.launch({ args: [resolve("."), "--disable-gpu-sandbox"], env: { ...process.env, ACROCLIP_TEST: "1", ACROCLIP_PROFILE: profile } });
   try {
      const page = await app.firstWindow();
      const recorder = () => page.evaluate(async () => (await window.acroClip.state()).recorder);
      const source = (await page.evaluate(() => window.acroClip.sources())).find((item) => item.kind === "screen")!;
      expect(source).toBeDefined();
      await page.evaluate(async (id) => {
         const state = await window.acroClip.state();
         await window.acroClip.savePreferences({ ...state.preferences, sourceId: id });
      }, source.id);
      const capture = async () => {
         await page.evaluate(() => window.acroClip.startRecording());
         await expect.poll(async () => (await recorder()).availableSeconds, { timeout: 30000 }).toBeGreaterThan(1.5);
      };
      await capture();
      const parent = await app.evaluate(() => process.pid);
      const [frozen, ...others] = recorders(parent);
      expect(frozen).toBeDefined();
      expect(others).toEqual([]);
      freeze(frozen!);
      const frozenAt = Date.now();
      await expect.poll(async () => (await recorder()).state, { timeout: 60000 }).toBe("error");
      console.log(`Frozen recorder reported after ${((Date.now() - frozenAt) / 1000).toFixed(1)} s`);
      expect((await recorder()).message).toContain("Capture stopped responding");
      // The open page lists screens, which starts an idle recorder once the frozen one is gone.
      await expect.poll(() => recorders(parent), { timeout: 15000 }).not.toContain(frozen);
      console.log("Frozen recorder", frozen, "gone, running now", recorders(parent));
      await capture();
      await page.evaluate(() => window.acroClip.saveClip());
      await expect.poll(async () => (await page.evaluate(() => window.acroClip.state())).clips.length, { timeout: 25000 }).toBe(1);
      await expect.poll(async () => (await recorder()).pendingSaves, { timeout: 25000 }).toBe(0);
   } finally {
      // Exiting while capturing asks first, and nobody answers here.
      await app
         .windows()[0]
         ?.evaluate(() => window.acroClip.stopRecording())
         .catch(() => undefined);
      await app.close();
   }
});
