import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installDate } from "./install-date";

describe("installDate", () => {
   let profile = "";
   afterEach(() => rm(profile, { recursive: true, force: true }));

   it("records the profile's creation on the first run and keeps it after", async () => {
      profile = await mkdtemp(join(tmpdir(), "acroclip-install-"));
      const created = Math.round((await stat(profile)).birthtimeMs);
      const first = await installDate(profile, profile, created + 60_000);
      expect(first).toBe(Math.min(created, created + 60_000));
      expect(JSON.parse(await readFile(join(profile, "install.json"), "utf8"))).toEqual({ installedAt: first });
      expect(await installDate(profile, join(profile, "missing"), first + 1e9)).toBe(first);
   });

   it("replaces an unreadable record with the current time when nothing seeds it", async () => {
      profile = await mkdtemp(join(tmpdir(), "acroclip-install-"));
      await writeFile(join(profile, "install.json"), "{oops");
      expect(await installDate(profile, join(profile, "missing"), 1234)).toBe(1234);
      expect(await installDate(profile, join(profile, "missing"), 9999)).toBe(1234);
   });
});
