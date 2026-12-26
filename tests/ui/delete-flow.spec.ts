import { test, expect, _electron as electron } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { defaultPreferences } from "../../src/shared/defaults";
import { mediaTool } from "./media-tool";

test("deleting in the player moves on to the next clip and keeps playing", async () => {
   const profile = await mkdtemp(join(tmpdir(), "acroclip-delete-flow-"));
   const collection = join(profile, "clips");
   await mkdir(collection, { recursive: true });
   const source = join(profile, "source.mp4");
   await promisify(execFile)(
      mediaTool("ffmpeg"),
      ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30", "-t", "20", "-c:v", "libx264", "-preset", "ultrafast", source],
      { windowsHide: true }
   );
   const footage = await readFile(source);
   // Clips sort by creation time, newest first.
   for (const name of ["Fourth", "Third", "Second", "First"]) {
      await writeFile(join(collection, `${name}.mp4`), footage);
      await wait(50);
   }
   await writeFile(
      join(profile, "preferences.json"),
      JSON.stringify({
         ...defaultPreferences,
         shortcuts: { ...defaultPreferences.shortcuts, toggleRecording: "" },
         audioSourcesVersion: undefined,
         audioSources: [],
         collection,
         setupComplete: true,
         shortcut: "Control+Alt+Shift+F11",
      })
   );
   const desktop = await electron.launch({
      args: [resolve("."), "--disable-gpu-sandbox"],
      env: { ...process.env, ACROCLIP_TEST: "1", ACROCLIP_PROFILE: profile },
   });
   try {
      const page = await desktop.firstWindow();
      const names = async () => (await page.evaluate(() => window.acroClip.state())).clips.map((clip) => clip.name).sort();
      const title = page.locator(".viewer-title h1");
      const video = page.locator(".viewer-main video");
      const paused = () => video.evaluate((node: HTMLVideoElement) => node.readyState < 2 || node.paused);
      await expect.poll(names).toEqual(["First", "Fourth", "Second", "Third"]);
      await page.getByRole("button", { name: "Library", exact: true }).click();
      await page.getByRole("button", { name: "Open First", exact: true }).click();
      await expect(title).toHaveText("First");

      await page.evaluate(() => {
         new MutationObserver(() => {
            if (!document.querySelector(".viewer-title h1")) document.body.dataset["wentBlank"] = "true";
         }).observe(document.body, { childList: true, subtree: true });
      });

      await page.getByRole("button", { name: "Play", exact: true }).click();
      await expect.poll(paused).toBe(false);
      await page.keyboard.press("Delete");
      await expect(title).toHaveText("Second");
      await expect.poll(paused).toBe(false);
      await expect.poll(names).toEqual(["Fourth", "Second", "Third"]);

      await page.getByRole("button", { name: "Undo", exact: true }).click();
      await expect.poll(names).toEqual(["First", "Fourth", "Second", "Third"]);
      await expect(title).toHaveText("Second");

      await page.getByRole("button", { name: "File actions", exact: true }).click();
      await page.getByRole("menuitem", { name: "Delete clip", exact: true }).click();
      await expect(title).toHaveText("Third");
      // Pressed again before the next video has loaded.
      await page.keyboard.press("Delete");
      await expect(title).toHaveText("Fourth");
      await expect.poll(paused).toBe(false);
      await expect.poll(names).toEqual(["First", "Fourth"]);
      await page.keyboard.press("ControlOrMeta+z");
      await expect.poll(names).toEqual(["First", "Fourth", "Third"]);

      await desktop.evaluate(({ ipcMain }) => {
         ipcMain.removeHandler("delete");
         ipcMain.handle("delete", () => {
            throw new Error("Fixture delete failure");
         });
      });
      await page.keyboard.press("Delete");
      await expect(page.locator(".toast.error")).toContainText("Fixture delete failure");
      await expect(title).toHaveText("Fourth");
      expect(await names()).toEqual(["First", "Fourth", "Third"]);
      expect(await page.evaluate(() => document.body.dataset["wentBlank"])).toBeUndefined();
   } finally {
      await desktop.close();
   }
});
