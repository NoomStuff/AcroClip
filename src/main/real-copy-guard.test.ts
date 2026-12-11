import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inside, mentionsOriginal, resolveTarget, writesOnOpen } from "./real-copy-guard";

describe("real copy guard", () => {
   let base: string;
   beforeEach(async () => {
      base = await mkdtemp(join(tmpdir(), "real-copy-guard-"));
      await mkdir(join(base, "copy", "collection"), { recursive: true });
   });
   afterEach(() => rm(base, { recursive: true, force: true }));

   it("allows paths in the copy, including ones that don't exist yet", () => {
      const root = resolveTarget(join(base, "copy"));
      expect(inside(root, resolveTarget(join(base, "copy", "collection", "new", "clip.mp4")))).toBe(true);
      expect(inside(root, root)).toBe(true);
   });

   it("refuses paths that leave the copy", () => {
      const root = resolveTarget(join(base, "copy"));
      expect(inside(root, resolveTarget(join(base, "copy", "..", "real", "clip.mp4")))).toBe(false);
      expect(inside(root, resolveTarget(join(base, "copy-sibling", "clip.mp4")))).toBe(false);
   });

   it("treats only writing open flags as writes", () => {
      expect(writesOnOpen(undefined)).toBe(false);
      expect(writesOnOpen("r")).toBe(false);
      expect(writesOnOpen("r+")).toBe(true);
      expect(writesOnOpen("a")).toBe(true);
      expect(writesOnOpen(0)).toBe(false);
      expect(writesOnOpen(1)).toBe(true);
   });

   it("spots an original path among child process arguments", () => {
      const original = join(base, "real");
      expect(mentionsOriginal(["-i", join(base, "copy", "a.mp4")], [original])).toBeUndefined();
      expect(mentionsOriginal(["-i", join(original, "a.mp4")], [original])).toBe(join(original, "a.mp4"));
   });
});
