import { test, expect, _electron as electron } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { defaultPreferences } from "../../src/shared/defaults";
import { mediaTool } from "./media-tool";

type Fixture = typeof globalThis & { held?: Promise<void>; release?: () => void };

async function launch(clips: string[]) {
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
   for (const name of clips.toReversed()) {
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
   const page = await desktop.firstWindow();
   const names = async () => (await page.evaluate(() => window.acroClip.state())).clips.map((clip) => clip.name).sort();
   const title = page.locator(".viewer-title h1");
   const video = page.locator(".viewer-main video");
   const paused = () => video.evaluate((node: HTMLVideoElement) => node.readyState < 2 || node.paused);
   const first = clips[0]!;
   try {
      await expect.poll(names).toEqual(clips.toSorted());
      await page.getByRole("button", { name: "Library", exact: true }).click();
      await page.getByRole("button", { name: `Open ${first}`, exact: true }).click();
      await expect(title).toHaveText(first);
   } catch (error) {
      await desktop.close();
      throw error;
   }
   return { desktop, page, names, title, video, paused };
}

test("deleting in the player moves on to the next clip and keeps playing", async () => {
   const { desktop, page, names, title, paused } = await launch(["First", "Second", "Third", "Fourth"]);
   try {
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

test("moving on before a clip has loaded keeps playing, and a paused player stays paused", async () => {
   const { desktop, page, names, title, video, paused } = await launch([..."ABCDEFGHIJKL"]);
   try {
      const urls = await page.evaluate(async () => Object.fromEntries((await window.acroClip.state()).clips.map((clip) => [clip.path, clip.playbackUrl])));
      await desktop.evaluate(({ ipcMain }, urls) => {
         const fixture = globalThis as Fixture;
         ipcMain.removeHandler("playback");
         ipcMain.handle("playback", async (_event, path: string) => {
            await fixture.held;
            return urls[path];
         });
      }, urls);
      const beforeLoading = async (keys: Array<[key: string, opens: string]>) => {
         await desktop.evaluate(() => {
            const fixture = globalThis as Fixture;
            fixture.held = new Promise((done) => (fixture.release = done));
         });
         for (const [key, opens] of keys) {
            await page.keyboard.press(key);
            await expect(title).toHaveText(opens);
         }
         await desktop.evaluate(() => (globalThis as Fixture).release!());
      };
      const staysPaused = async () => {
         await expect(video).toHaveClass(/ready/);
         await page.waitForTimeout(300);
         expect(await paused()).toBe(true);
      };

      await page.getByRole("button", { name: "Play", exact: true }).click();
      await expect.poll(paused).toBe(false);
      await beforeLoading([
         ["PageDown", "B"],
         ["PageDown", "C"],
      ]);
      await expect.poll(paused).toBe(false);
      await beforeLoading([
         ["PageDown", "D"],
         ["Delete", "E"],
      ]);
      await expect.poll(paused).toBe(false);

      // Going back to the clip that was playing starts it over, however far in it was.
      await video.evaluate((node: HTMLVideoElement) => (node.currentTime = 10));
      await expect.poll(() => video.evaluate((node: HTMLVideoElement) => !node.seeking && node.currentTime)).toBeGreaterThanOrEqual(10);
      await beforeLoading([
         ["PageDown", "F"],
         ["PageUp", "E"],
      ]);
      await expect.poll(paused).toBe(false);
      expect(await video.evaluate((node: HTMLVideoElement) => node.currentTime)).toBeLessThan(10);

      // Both presses arrive before the window draws again, and the second belongs to the clip the first one opened.
      await page.evaluate(() => {
         for (const detail of ["nextClip", "deleteClip"]) window.dispatchEvent(new CustomEvent("acroclip-shortcut", { detail }));
      });
      await expect(title).toHaveText("G");
      await expect.poll(names).toEqual([..."ABCEGHIJKL"]);
      await expect.poll(paused).toBe(false);

      // The file has loaded here, but the player hasn't started it yet.
      await page.evaluate(() => {
         const press = (detail: string) => window.dispatchEvent(new CustomEvent("acroclip-shortcut", { detail }));
         window.addEventListener("loadedmetadata", () => press("deleteClip"), { capture: true, once: true });
         press("nextClip");
      });
      await expect(title).toHaveText("I");
      await expect.poll(paused).toBe(false);

      await page.getByRole("button", { name: "Pause", exact: true }).click();
      await beforeLoading([
         ["PageDown", "J"],
         ["Delete", "K"],
      ]);
      await staysPaused();

      // A clip that played to its end says nothing about the paused one opened after it.
      await page.getByRole("button", { name: "Play", exact: true }).click();
      await expect.poll(paused).toBe(false);
      await video.evaluate((node: HTMLVideoElement) => (node.currentTime = node.duration - 0.05));
      await expect.poll(() => video.evaluate((node: HTMLVideoElement) => node.ended)).toBe(true);
      await page.keyboard.press("PageDown");
      await expect(title).toHaveText("L");
      await staysPaused();
      await page.keyboard.press("Delete");
      await expect(title).toHaveText("K");
      await staysPaused();
      await expect.poll(names).toEqual([..."ABCEGIK"]);
   } finally {
      await desktop.close();
   }
});
