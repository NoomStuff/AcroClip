import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { dependencyNotices } from "./generate-notices";

describe("production dependency notices", () => {
   it("refuses to replace a missing license with only the package license identifier", async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "acroclip-notices-"));
      try {
         await mkdir(path.join(root, "node_modules", "app"), { recursive: true });
         await writeFile(path.join(root, "package.json"), JSON.stringify({ dependencies: { app: "1" } }));
         await writeFile(path.join(root, "node_modules", "app", "package.json"), JSON.stringify({ name: "app", version: "1", license: "MIT" }));
         await expect(dependencyNotices(root)).rejects.toThrow("No license text found");
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
});
