import { test, expect, _electron as electron } from "@playwright/test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defaultPreferences } from "../../src/shared/defaults";

async function launch(preferences: object, args: string[] = []) {
   const profile = await mkdtemp(join(tmpdir(), "acroclip-idle-"));
   const collection = join(profile, "clips");
   await mkdir(collection);
   await writeFile(
      join(profile, "preferences.json"),
      JSON.stringify({ ...defaultPreferences, collection, setupComplete: true, autoRecord: false, ...preferences })
   );
   return electron.launch({
      args: [resolve("."), "--disable-gpu-sandbox", ...args],
      env: { ...process.env, ACROCLIP_TEST: "1", ACROCLIP_TEST_ACTIVITY: "1", ACROCLIP_PROFILE: profile },
   });
}

test("endless animations stop while nobody uses the window, and run again on focus", async () => {
   const application = await launch({});
   try {
      const page = await application.firstWindow();
      await expect(page.getByRole("button", { name: "Library", exact: true })).toBeVisible();
      const playState = () =>
         page.evaluate(() => {
            const spinner = document.body.appendChild(Object.assign(document.createElement("i"), { className: "spin" }));
            const state = getComputedStyle(spinner).animationPlayState;
            spinner.remove();
            return state;
         });
      const focus = () =>
         application.evaluate(({ BrowserWindow }) => {
            const window = BrowserWindow.getAllWindows()[0]!;
            window.show();
            window.focus();
         });
      await focus();
      await expect.poll(playState).toBe("running");
      await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.blur());
      await expect.poll(playState, { timeout: 20_000 }).toBe("paused");
      await focus();
      await expect.poll(playState).toBe("running");
   } finally {
      await application.close();
   }
});

test("a login start into the tray loads no page until the window opens", async () => {
   test.skip(process.platform === "linux", "Linux needs the page to decode its icons");
   const application = await launch({ startWithOS: true, startInTray: true }, ["--startup"]);
   try {
      await new Promise((done) => setTimeout(done, 4000));
      expect(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(0);
      const opened = application.waitForEvent("window");
      await application.evaluate(({ app }) => void app.emit("activate"));
      await expect((await opened).getByRole("button", { name: "Library", exact: true })).toBeVisible();
      expect(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isVisible())).toBe(true);
   } finally {
      await application.close();
   }
});
