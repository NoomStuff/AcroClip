import { describe, expect, it } from "vitest";
import { type ElfVersions, type RuntimeLibrary, type RuntimeLibraryManifest } from "./linux-libraries";
import { glibcProblem, linuxRecorderRuntime, resolveRuntimeLibraries, type HostLibraries } from "./linux-runtime";

const host = (soname: string, defines: string[] = []): RuntimeLibrary => ({ soname, class: "host", directory: `lib/fallback/${soname}`, defines, needs: [] });
const manifest = (libraries: RuntimeLibrary[]): RuntimeLibraryManifest => ({ version: 1, machine: 62, libraries });
const system = (files: Record<string, Partial<ElfVersions>>, directories = ["/usr/lib64", "/usr/lib"]): HostLibraries => ({
   directories,
   versions: (file) => {
      const found = files[file];
      return found ? { machine: 62, defines: [], needs: {}, ...found } : undefined;
   },
});

describe("Linux recorder library resolution", () => {
   it("uses a host copy that defines every version our binaries need, newest C++ runtime included", () => {
      const result = resolveRuntimeLibraries(
         manifest([
            { ...host("libstdc++.so.6", ["GLIBCXX_3.4", "GLIBCXX_3.4.32"]), needs: ["GLIBCXX_3.4", "GLIBCXX_3.4.32"] },
            { soname: "libobs.so.30", class: "bundled", directory: "lib", defines: [], needs: [] },
         ]),
         system({ "/usr/lib/libstdc++.so.6": { defines: ["GLIBCXX_3.4", "GLIBCXX_3.4.32", "GLIBCXX_3.4.34"] } })
      );
      expect([...result.host]).toEqual([["libstdc++.so.6", "/usr/lib/libstdc++.so.6"]]);
      expect(result.fallbacks.size).toBe(0);
      expect(result.directories).toEqual(["lib"]);
   });

   it("loads our copy when the host lacks a library or has an older one", () => {
      const result = resolveRuntimeLibraries(
         manifest([
            { ...host("libstdc++.so.6"), needs: ["GLIBCXX_3.4.32"] },
            host("libpipewire-0.3.so.0"),
            { soname: "libobs.so.30", class: "bundled", directory: "lib", defines: [], needs: [] },
         ]),
         system({ "/usr/lib/libstdc++.so.6": { defines: ["GLIBCXX_3.4.30"] } })
      );
      expect([...result.fallbacks]).toEqual([
         ["libstdc++.so.6", "older"],
         ["libpipewire-0.3.so.0", "missing"],
      ]);
      expect(result.directories).toEqual(["lib/fallback/libstdc++.so.6", "lib/fallback/libpipewire-0.3.so.0", "lib"]);
   });

   it("skips a multilib copy built for another architecture", () => {
      const result = resolveRuntimeLibraries(
         manifest([host("libva.so.2")]),
         system({ "/usr/lib64/libva.so.2": { machine: 3 }, "/usr/lib/libva.so.2": {} }, ["/usr/lib64", "/usr/lib"])
      );
      expect(result.host.get("libva.so.2")).toBe("/usr/lib/libva.so.2");
   });
});

describe("Linux recorder environment", () => {
   const libraries = manifest([
      host("libva.so.2"),
      host("libdrm.so.2"),
      { soname: "libobs.so.30", class: "bundled", directory: "lib", defines: [], needs: [] },
   ]);

   it("adds fallback directories without preloading anything into the recorder's children", () => {
      const { environment } = linuxRecorderRuntime(
         "/app/recorder",
         { LD_LIBRARY_PATH: "/custom/lib", LD_PRELOAD: "/custom/override.so" },
         "x64",
         libraries,
         system({ "/usr/lib/libdrm.so.2": {} })
      );
      expect(environment["LD_LIBRARY_PATH"]).toBe("/app/recorder/lib/fallback/libva.so.2:/app/recorder/lib:/custom/lib");
      expect(environment["LD_PRELOAD"]).toBe("/custom/override.so");
      expect(environment["ACROCLIP_LIBRARY_FALLBACKS"]).toBe("libva.so.2 (missing)");
      expect(environment["LIBVA_DRIVERS_PATH"]).toContain("/usr/lib/dri");
   });

   it("drops the AppImage's own library folder, whose Electron libraries would shadow host copies", () => {
      const { environment } = linuxRecorderRuntime(
         "/tmp/.mount_Acro/resources/recorder",
         { APPDIR: "/tmp/.mount_Acro", LD_LIBRARY_PATH: "/tmp/.mount_Acro/usr/lib:/opt/cuda/lib64:/tmp/.mount_Across/lib" },
         "x64",
         libraries,
         system({ "/usr/lib/libdrm.so.2": {}, "/usr/lib/libva.so.2": {} })
      );
      expect(environment["LD_LIBRARY_PATH"]).toBe("/tmp/.mount_Acro/resources/recorder/lib:/opt/cuda/lib64:/tmp/.mount_Across/lib");
   });
});

describe("Linux glibc floor", () => {
   const manifest = (glibc?: string): RuntimeLibraryManifest => ({ version: 1, machine: 62, ...(glibc ? { glibc } : {}), libraries: [] });
   it("refuses a host older than the runtime glibc floor", () => {
      expect(glibcProblem("/r", "2.35", manifest("2.38"))).toContain("2.38");
      expect(glibcProblem("/r", "2.38", manifest("2.38"))).toBeUndefined();
      expect(glibcProblem("/r", "2.40", manifest("2.38"))).toBeUndefined();
      expect(glibcProblem("/r", null, manifest("2.38"))).toBeDefined();
   });
});
