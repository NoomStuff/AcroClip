import { test, expect, _electron as electron, type ElectronApplication, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { defaultPreferences } from "../../src/shared/defaults";
import { mediaTool } from "./media-tool";

const key = "Control+Alt+Shift+F9";
type Pressable = typeof globalThis & { press?: () => void };

async function launch(clips: string[]) {
   const profile = await mkdtemp(join(tmpdir(), "acroclip-last-clips-"));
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
   try {
      await expect.poll(async () => (await page.evaluate(() => window.acroClip.state())).clips.length).toBe(clips.length);
      // The test can't press a key outside the app everywhere, so it holds on to what the key runs.
      await desktop.evaluate(({ globalShortcut }, wanted) => {
         const register = globalShortcut.register.bind(globalShortcut);
         globalShortcut.register = (accelerator, callback) => {
            if (accelerator === wanted) (globalThis as Pressable).press = callback;
            return register(accelerator, callback);
         };
      }, key);
      await page.evaluate(async (lastClips) => {
         const { preferences } = await window.acroClip.state();
         await window.acroClip.savePreferences({ ...preferences, shortcuts: { ...preferences.shortcuts, lastClips } }, ["shortcuts"]);
         await window.acroClip.category("create", { name: "Clutch" });
      }, key);
   } catch (error) {
      await desktop.close();
      throw error;
   }
   return { desktop, page };
}

const press = (desktop: ElectronApplication) => desktop.evaluate(() => (globalThis as Pressable).press!());
async function open(desktop: ElectronApplication): Promise<Page> {
   const opened = desktop.waitForEvent("window");
   await press(desktop);
   return opened;
}

test("the last clips open over the game to preview, tag, copy and delete", async () => {
   const { desktop, page } = await launch(["First", "Second", "Third", "Fourth"]);
   const clip = async (name: string) => (await page.evaluate(() => window.acroClip.state())).clips.find((item) => item.name === name);
   try {
      const overlay = await open(desktop);
      const name = overlay.getByRole("heading");
      const video = () => overlay.locator("video").evaluate((node: HTMLVideoElement) => ({ time: node.currentTime, muted: node.muted }));
      await expect(name).toHaveText("First");
      // Without a loudest moment, the last ten of its twenty seconds loop.
      await expect.poll(async () => (await video()).time).toBeGreaterThan(10.1);
      expect((await video()).muted).toBe(true);
      await overlay.locator("video").evaluate((node: HTMLVideoElement) => (node.currentTime = 19.8));
      await expect.poll(async () => (await video()).time).toBeLessThan(12);
      const [covered, whole] = await desktop.evaluate(({ BrowserWindow, screen }) => {
         const bounds = BrowserWindow.getAllWindows()
            .find((window) => window.webContents.getURL().includes("overlay.html"))!
            .getBounds();
         return [bounds, screen.getDisplayMatching(bounds).bounds];
      });
      expect(covered).toEqual(whole);

      await overlay.keyboard.press("PageUp");
      await expect(name).toHaveText("Second");
      await overlay.mouse.wheel(0, -100);
      await expect(name).toHaveText("Third");
      await overlay.keyboard.press("PageDown");
      await expect(name).toHaveText("Second");
      await expect(overlay.locator("video")).toHaveCount(1);
      await overlay.keyboard.press("1");
      await expect(overlay.locator(".overlay-tag")).toHaveText("Clutch");
      expect((await clip("Second"))?.categories).toHaveLength(1);
      // Held at its very edge, a button shrinks away from the pointer, and the click still counts.
      await overlay.getByRole("button", { name: "Tags", exact: true }).click({ position: { x: 1, y: 24 }, delay: 300 });
      await overlay.getByRole("menuitemcheckbox", { name: "Clutch" }).click();
      await expect(overlay.locator(".overlay-tag")).toHaveCount(0);
      // Escape only closes the open tags.
      await overlay.keyboard.press("Escape");
      await expect(overlay.getByRole("menu")).toHaveCount(0);

      // A name can hold the digits that otherwise tag the clip.
      await name.getByRole("button").dblclick();
      await overlay.keyboard.type("Ace 1");
      await overlay.keyboard.press("Enter");
      await expect(name).toHaveText("Ace 1");
      await expect.poll(async () => (await clip("Ace 1"))?.categories).toEqual([]);
      await overlay.keyboard.press("F2");
      await overlay.keyboard.type("Never mind");
      await overlay.keyboard.press("Escape");
      await expect(name).toHaveText("Ace 1");
      await overlay.keyboard.press("F2");
      await overlay.keyboard.type("Second");
      await overlay.keyboard.press("Enter");
      await expect(name).toHaveText("Second");
      await expect.poll(() => clip("Second")).toBeDefined();

      await overlay.getByRole("button", { name: "Copy clip", exact: true }).click();
      await expect(overlay.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
      await expect.poll(async () => (await clip("Second"))?.shared).toBe(true);

      await overlay.keyboard.press("Delete");
      await expect(name).toHaveText("Third");
      expect(await clip("Second")).toBeUndefined();
      await overlay.getByRole("button", { name: "Undo", exact: true }).click();
      await expect(name).toHaveText("Second");
      expect(await clip("Second")).toBeDefined();

      expect(await overlay.evaluate(() => window.acroClip.state().catch(String))).toContain("Unknown window");
   } finally {
      await desktop.close();
   }
});

test("a click plays the clip in the main window and closes the menu", async () => {
   const { desktop, page } = await launch(["First", "Second"]);
   try {
      const overlay = await open(desktop);
      await expect(overlay.getByRole("heading")).toHaveText("First");
      await overlay.keyboard.press("PageUp");
      const closed = overlay.waitForEvent("close");
      await overlay.getByRole("button", { name: "Play Second", exact: true }).click();
      await closed;
      await expect(page.getByRole("heading", { name: "Second", exact: true })).toBeVisible();
      await expect.poll(() => page.locator("video.player-video").evaluate((node: HTMLVideoElement) => node.currentTime)).toBeGreaterThan(0.2);
   } finally {
      await desktop.close();
   }
});

test("the key and Escape close the last clips, and the window goes with them", async () => {
   const { desktop, page } = await launch(["Only"]);
   try {
      // Escape closes the page before the key is let go, which fails the press.
      for (const close of [() => press(desktop), (overlay: Page) => overlay.keyboard.press("Escape").catch(() => undefined)]) {
         const overlay = await open(desktop);
         await expect(overlay.getByRole("heading")).toHaveText("Only");
         const closed = overlay.waitForEvent("close");
         await Promise.all([closed, close(overlay)]);
         expect(desktop.windows()).toEqual([page]);
      }
      // A key counts from the moment the clip shows, sooner than the test itself can press one.
      await desktop.context().addInitScript(() => {
         new MutationObserver((_changes, observer) => {
            if (!document.querySelector(".overlay-clip")) return;
            observer.disconnect();
            window.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete" }));
         }).observe(document, { childList: true, subtree: true });
      });
      const overlay = await open(desktop);
      await expect(overlay.getByText("No clips yet")).toBeVisible();
      await overlay.keyboard.press("Control+Z");
      await expect(overlay.getByRole("heading")).toHaveText("Only");
   } finally {
      await desktop.close();
   }
});
