import { test, expect, _electron as electron, type Page } from "@playwright/test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defaultPreferences } from "../../src/shared/defaults";

async function launch() {
   const profile = await mkdtemp(join(tmpdir(), "acroclip-notifications-"));
   const collection = join(profile, "clips");
   await mkdir(collection, { recursive: true });
   await writeFile(
      join(profile, "preferences.json"),
      JSON.stringify({ ...defaultPreferences, collection, setupComplete: true, shortcut: "Control+Alt+Shift+F11" })
   );
   const desktop = await electron.launch({
      args: [resolve("."), "--disable-gpu-sandbox"],
      env: { ...process.env, ACROCLIP_TEST: "1", ACROCLIP_PROFILE: profile },
   });
   const page = await desktop.firstWindow();
   await expect(page.getByRole("button", { name: "Library", exact: true })).toBeVisible();
   return { desktop, page };
}

const fail = (page: Page, message: string) =>
   page.evaluate((message) => window.dispatchEvent(new CustomEvent("acroclip-feedback", { detail: { kind: "notice", message, error: true } })), message);

/** Drags a card by hand and rests before letting go, so only the distance counts. */
async function pull(page: Page, title: string, distance: number) {
   const card = page.locator(".toast", { hasText: title });
   await card.evaluate((node) => Promise.all(node.getAnimations().map((animation) => animation.finished)));
   const box = (await card.boundingBox())!;
   const from = { x: box.x + 60, y: box.y + 16 };
   await page.mouse.move(from.x, from.y);
   await page.mouse.down();
   await page.mouse.move(from.x + distance, from.y, { steps: 8 });
   await page.waitForTimeout(120);
   await page.mouse.up();
   await page.mouse.move(400, 10);
}

test("problems are thrown away, brought back, put in their chip and fanned out again", async () => {
   const { desktop, page } = await launch();
   const cards = page.locator(".toast");
   const chip = page.locator(".notification-area > .notification-chip");
   try {
      await fail(page, "First problem");
      await expect(cards).toHaveCount(1);
      await pull(page, "First problem", -90);
      await expect(cards).toHaveCount(1);
      await pull(page, "First problem", -170);
      await expect(cards).toHaveCount(0);
      await expect(chip).toHaveCount(0);
      await expect(page.locator(".job-chip")).toHaveCount(0);
      await page.keyboard.press("ControlOrMeta+z");
      await expect(cards).toHaveText(/First problem/);
      await pull(page, "First problem", 80);
      await expect(cards).toHaveCount(0);
      await expect(chip).toContainText("First problem");

      await fail(page, "Second problem");
      await page.keyboard.press("F6");
      await page.keyboard.press("ArrowRight");
      await expect(chip).toContainText("Second problem");
      await page.getByRole("button", { name: "Show all 2 errors", exact: true }).click();
      await expect(cards).toHaveText([/First problem/, /Second problem/]);
      await page.getByRole("button", { name: "Dismiss all", exact: true }).click();
      await expect(cards).toHaveCount(0);
      await expect(chip).toHaveCount(0);
      await page.keyboard.press("ControlOrMeta+z");
      await expect(chip).toContainText("Second problem");
   } finally {
      await desktop.close();
   }
});

test("a stack taller than the window scrolls from the newest to the oldest", async () => {
   const { desktop, page } = await launch();
   const title = (number: number) => `Problem ${String(number).padStart(2, "0")}`;
   const card = (number: number) => page.locator(".toast", { hasText: title(number) });
   const scrollTop = () => page.locator(".toast-scroll").evaluate((node) => Math.abs(node.scrollTop));
   try {
      for (let number = 1; number <= 20; number++) await fail(page, title(number));
      await expect(page.locator(".toast")).toHaveCount(3);
      await page.getByRole("button", { name: "Show all 17 errors", exact: true }).click();
      await expect(page.locator(".toast")).toHaveCount(20);
      await expect(card(20)).toBeInViewport();
      await expect(card(1)).toBeAttached();
      await expect(card(1)).not.toBeInViewport();
      await card(17).hover();
      await page.mouse.wheel(0, -5_000);
      await expect(card(1)).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole("button", { name: "Dismiss all", exact: true })).toBeInViewport({ ratio: 1 });
      expect(await scrollTop()).toBeGreaterThan(100);
      await pull(page, title(2), -170);
      await expect(card(2)).toHaveCount(0);
      await expect(card(1)).toBeInViewport({ ratio: 1 });
   } finally {
      await desktop.close();
   }
});
