import { describe, expect, it } from "vitest";
import { newestGlibc, type ElfVersions, type RuntimeLibrary, type RuntimeLibraryManifest } from "./linux-libraries";
import { glibcProblem, hostLibraryDirectories, linuxRecorderRuntime, resolveRuntimeLibraries, type HostLibraries } from "./linux-runtime";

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

   it("loads our copy of a host library whose own dependency would come from an older bundled copy", () => {
      const result = resolveRuntimeLibraries(
         manifest([
            host("libpulse.so.0"),
            host("libdbus-1.so.3"),
            { soname: "libsndfile.so.1", class: "bundled", directory: "lib", defines: ["libsndfile.so.1.0"], needs: [] },
         ]),
         system({
            "/usr/lib/libpulse.so.0": { needs: { "libsndfile.so.1": ["libsndfile.so.1.2"], "libc.so.6": ["GLIBC_2.38"] } },
            "/usr/lib/libdbus-1.so.3": { needs: { "libsndfile.so.1": ["libsndfile.so.1.0"] } },
         })
      );
      expect([...result.fallbacks]).toEqual([["libpulse.so.0", "dependency"]]);
      expect([...result.host.keys()]).toEqual(["libdbus-1.so.3"]);
   });

   it("re-checks host libraries that depended on one that fell back", () => {
      const result = resolveRuntimeLibraries(
         manifest([
            host("libgio-2.0.so.0"),
            host("libglib-2.0.so.0", ["G_1"]),
            { soname: "libold.so.1", class: "bundled", directory: "lib", defines: [], needs: [] },
         ]),
         system({
            "/usr/lib/libgio-2.0.so.0": { needs: { "libglib-2.0.so.0": ["G_2"] } },
            "/usr/lib/libglib-2.0.so.0": { defines: ["G_1", "G_2"], needs: { "libold.so.1": ["OLD_2"] } },
         })
      );
      expect([...result.fallbacks]).toEqual([
         ["libglib-2.0.so.0", "dependency"],
         ["libgio-2.0.so.0", "dependency"],
      ]);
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

   it("leaves VAAPI driver lookup to the host's own libva, and keeps a user driver path", () => {
      const hostVa = system({ "/usr/lib/libdrm.so.2": {}, "/usr/lib/libva.so.2": {} });
      const { environment } = linuxRecorderRuntime("/app", { ACROCLIP_LIBRARY_FALLBACKS: "stale" }, "x64", libraries, hostVa);
      expect(environment["LIBVA_DRIVERS_PATH"]).toBeUndefined();
      expect(environment["LD_PRELOAD"]).toBeUndefined();
      expect(environment["ACROCLIP_LIBRARY_FALLBACKS"]).toBeUndefined();
      const custom = linuxRecorderRuntime("/app", { LIBVA_DRIVERS_PATH: "/opt/dri" }, "x64", libraries, system({})).environment;
      expect(custom["LIBVA_DRIVERS_PATH"]).toBe("/opt/dri");
   });

   it("keeps every library in lib/ for a runtime staged without a library manifest", () => {
      const { environment, resolution } = linuxRecorderRuntime("/app", {}, "x64", undefined, system({}));
      expect(environment["LD_LIBRARY_PATH"]).toBe("/app/lib");
      expect(resolution).toBeUndefined();
   });

   it("searches the distro's library directories, then the ones ld.so.conf includes", () => {
      const files: Record<string, string> = {
         "/etc/ld.so.conf": "# comment\ninclude /etc/ld.so.conf.d/*.conf\n/opt/extra/lib\n",
         "/etc/ld.so.conf.d/a.conf": "/usr/lib/x86_64-linux-gnu/pulseaudio\ninclude /etc/ld.so.conf\n",
         "/etc/ld.so.conf.d/b.conf": "/usr/lib64/dri-freeworld # tail comment\n",
         "/etc/ld.so.conf.d/notes.txt": "/ignored\n",
      };
      const directories = hostLibraryDirectories(
         "x64",
         (file) => files[file],
         (directory) => (directory === "/etc/ld.so.conf.d" ? ["b.conf", "a.conf", "notes.txt"] : [])
      );
      expect(directories).toEqual([
         "/usr/lib/x86_64-linux-gnu",
         "/lib/x86_64-linux-gnu",
         "/usr/lib64",
         "/lib64",
         "/usr/lib",
         "/lib",
         "/usr/lib/x86_64-linux-gnu/pulseaudio",
         "/usr/lib64/dri-freeworld",
         "/opt/extra/lib",
      ]);
      expect(
         hostLibraryDirectories(
            "arm64",
            () => undefined,
            () => []
         )[0]
      ).toBe("/usr/lib/aarch64-linux-gnu");
   });
});

describe("Linux glibc floor", () => {
   const manifest = (glibc?: string): RuntimeLibraryManifest => ({ version: 1, machine: 62, ...(glibc ? { glibc } : {}), libraries: [] });
   it("finds the newest GLIBC_ tag numerically", () => {
      expect(newestGlibc(["GLIBC_2.4", "GLIBC_2.38", "GLIBC_2.17", "GLIBCXX_3.4.32", "GLIBC_PRIVATE"])).toBe("2.38");
      expect(newestGlibc(["GCC_3.0"])).toBeUndefined();
   });
   it("refuses an older host with the versions and distros that work", () => {
      expect(glibcProblem("/r", "2.35", manifest("2.38"))).toBe(
         "Capture needs glibc 2.38 or newer, and this system has 2.35. Ubuntu 24.04, Linux Mint 22, Debian 13, Fedora 39 and later releases work."
      );
      expect(glibcProblem("/r", "2.38", manifest("2.38"))).toBeUndefined();
      expect(glibcProblem("/r", "2.40", manifest("2.38"))).toBeUndefined();
      expect(glibcProblem("/r", null, manifest("2.38"))).toContain("glibc 2.38 or newer");
   });
   it("trusts runtimes staged before the floor was recorded", () => {
      expect(glibcProblem("/r", "2.31", manifest())).toBeUndefined();
      expect(glibcProblem("/r", "2.31", undefined)).toBeUndefined();
   });
});
