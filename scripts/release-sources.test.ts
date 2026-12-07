import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { describe, it, expect } from "vitest";
import { validateRecorderBuild, hashFile, hashTarContents, inventory, releaseInventory, validateKit, type SourceKit } from "./release-sources.ts";

describe("release source evidence", () => {
   it.each(["native/clip-writer.cpp", "native/clip-writer.hpp"])("rejects omitted or altered consumed clip-writer source %s", async (consumed) => {
      const folder = await mkdtemp(path.join(os.tmpdir(), "acroclip-clip-writer-provenance-"));
      try {
         const inputs = ["native/recorder.cpp", "native/clip-writer.cpp", "native/clip-writer.hpp", "native/CMakeLists.txt", "scripts/build-native.ts"];
         const sourceHashes: Record<string, string> = {};
         for (const input of inputs) {
            const file = path.join(folder, input);
            await mkdir(path.dirname(file), { recursive: true });
            await writeFile(file, input);
            sourceHashes[input] = await hashFile(file);
         }
         const provenance = { sourceHashes, binaryHashes: { "acroclip-recorder.exe": "actual-helper" } };
         const staged = [{ path: "recorder/acroclip-recorder.exe", sha256: "actual-helper", size: 1 }];
         expect(await validateRecorderBuild(provenance, staged, folder)).toEqual([]);
         const recorded = sourceHashes[consumed]!;
         delete sourceHashes[consumed];
         expect(await validateRecorderBuild(provenance, staged, folder)).toContain(`Recorder build-input hash absent or stale: ${consumed}`);
         sourceHashes[consumed] = recorded;
         await writeFile(path.join(folder, consumed), "changed worker implementation");
         expect(await validateRecorderBuild(provenance, staged, folder)).toContain(`Recorder build-input hash absent or stale: ${consumed}`);
      } finally {
         await rm(folder, { recursive: true, force: true });
      }
   });
   it("includes Electron's shared FFmpeg module in the release digest", async () => {
      const folder = await mkdtemp(path.join(os.tmpdir(), "acroclip-electron-source-"));
      try {
         const directory = path.join(folder, "node_modules/electron/dist");
         await mkdir(directory, { recursive: true });
         const binary = path.join(directory, "ffmpeg.dll");
         await writeFile(binary, "first build");
         const first = await releaseInventory(folder);
         expect(first).toEqual([{ path: "electron/ffmpeg.dll", sha256: await hashFile(binary), size: 11 }]);
         await writeFile(binary, "second build");
         expect(await releaseInventory(folder)).not.toEqual(first);
      } finally {
         await rm(folder, { recursive: true, force: true });
      }
   });
   it("pins source contents across gzip encoders and rejects damaged archives", async () => {
      const folder = await mkdtemp(path.join(os.tmpdir(), "acroclip-source-content-"));
      try {
         const source = Buffer.from("captured source bytes\n".repeat(1000));
         const fast = gzipSync(source, { level: 1 });
         const compact = gzipSync(source, { level: 9 });
         expect(fast.equals(compact)).toBe(false);
         const files = [path.join(folder, "fast.tar.gz"), path.join(folder, "compact.tar.gz")];
         await Promise.all([writeFile(files[0]!, fast), writeFile(files[1]!, compact)]);
         const expected = createHash("sha256").update(source).digest("hex");
         expect(await Promise.all(files.map(hashTarContents))).toEqual([expected, expected]);
         await writeFile(files[1]!, gzipSync(Buffer.concat([source, Buffer.from("changed")])));
         expect(await hashTarContents(files[1]!)).not.toBe(expected);
         await writeFile(files[0]!, "not a gzip archive");
         await expect(hashTarContents(files[0]!)).rejects.toThrow();
      } finally {
         await rm(folder, { recursive: true, force: true });
      }
   });
   it("rejects changed staged binaries and damaged archives, and cannot clear only core sources", async () => {
      const folder = await mkdtemp(path.join(os.tmpdir(), "acroclip-source-kit-"));
      try {
         await mkdir(path.join(folder, "resources", "media"), { recursive: true });
         const binary = path.join(folder, "resources", "media", "ffmpeg.exe");
         const archive = path.join(folder, "source.tar.gz");
         await writeFile(binary, "original binary");
         await writeFile(archive, "source fixture");
         const kit: SourceKit = {
            version: 1,
            createdAt: "",
            platform: "win32-x64",
            appCommit: "",
            appDirty: false,
            publicInstallerReady: false,
            staged: await inventory(path.join(folder, "resources", "media"), "media"),
            blockers: [],
            sources: [{ path: "source.tar.gz", sha256: await hashFile(archive), size: 14, repository: "test/test", commit: "abc", url: "", licenses: [] }],
         };
         expect((await validateKit(kit, folder, folder)).some((blocker) => blocker.includes("Missing dependency evidence"))).toBe(true);
         await writeFile(binary, "different binary");
         await writeFile(archive, "damaged source");
         const blockers = await validateKit(kit, folder, folder);
         expect(blockers.some((blocker) => blocker.includes("Staged files changed"))).toBe(true);
         expect(blockers.some((blocker) => blocker.includes("Missing or changed source-kit file"))).toBe(true);
      } finally {
         await rm(folder, { recursive: true, force: true });
      }
   });
});
