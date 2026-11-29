import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { portalTokenStore } from "./portal-token";

const roots: string[] = [];
afterEach(async () => {
   for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function folder() {
   const root = await mkdtemp(join(tmpdir(), "acroclip-portal-token-"));
   roots.push(root);
   return root;
}

describe("portal restore token", () => {
   it("starts empty and keeps the latest token in a private file", async () => {
      const file = join(await folder(), "portal-restore-token");
      const store = portalTokenStore(file);
      expect(store.read()).toBe("");
      store.write("abc-123");
      expect(store.read()).toBe("abc-123");
      await expect.poll(() => readFile(file, "utf8").catch(() => "")).toBe("abc-123");
      if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect(portalTokenStore(file).read()).toBe("abc-123");
   });
   it("ignores damaged files and invalid tokens", async () => {
      const file = join(await folder(), "portal-restore-token");
      await writeFile(file, "has spaces\nand lines");
      const store = portalTokenStore(file);
      expect(store.read()).toBe("");
      store.write("bad token");
      store.write("");
      expect(store.read()).toBe("");
   });
});
