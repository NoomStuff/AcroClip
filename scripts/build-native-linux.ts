import { chmod, copyFile, cp, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";

const version = process.arch === "arm64" ? "30.2.3.1" : "32.2.0";
const packageVersion = process.arch === "arm64" ? "30.2.3+dfsg-3~bpo24.04.1" : "32.2.0-0obsproject1~noble";
const root = process.cwd();
const runtime = path.resolve(process.env["ACROCLIP_RECORDER_STAGE"] ?? "resources/recorder");
if (runtime !== path.join(root, "resources", "recorder") && !runtime.startsWith(path.join(root, ".cache") + path.sep))
   throw new Error("Linux recorder staging must remain inside resources/recorder or the workspace .cache directory");
const run = (command: string, args: string[]): string => {
   const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
   if (result.status !== 0) throw new Error(`${command} failed\n${result.stdout}\n${result.stderr}`);
   return result.stdout;
};
if (process.platform !== "linux" || (process.arch !== "x64" && process.arch !== "arm64")) throw new Error("This backend supports Linux x64 and arm64");
if (run("pkg-config", ["--modversion", "libobs"]).trim() !== version || run("dpkg-query", ["-W", "-f=${Version}", "obs-studio"]).trim() !== packageVersion)
   throw new Error(`Install obs-studio=${packageVersion}. Headers and runtime must match ${version}`);
const output = path.join(root, ".cache", "native-linux-build");
run("python3", ["scripts/build-wayland-module.py"]);
const waylandModule = path.join(root, ".cache/wayland-module-build/linux-pipewire.so");
const waylandProvenance: unknown = JSON.parse(await readFile(path.join(root, ".cache/wayland-module-build/provenance.json"), "utf8"));
run("cmake", ["-S", path.join(root, "native"), "-B", output, "-DCMAKE_BUILD_TYPE=Release"]);
run("cmake", ["--build", output, "--clean-first", "-j2"]);
await rm(runtime, { recursive: true, force: true });
await mkdir(runtime, { recursive: true });
await copyFile(path.join(output, "notifications", "acroclip-notifier"), path.join(runtime, "acroclip-notifier"));
await chmod(path.join(runtime, "acroclip-notifier"), 0o755);
await mkdir(path.join(runtime, "lib"), { recursive: true });
await mkdir(path.join(runtime, "obs-plugins"), { recursive: true });
await copyFile(path.join(output, "acroclip-recorder"), path.join(runtime, "acroclip-recorder"));
const mux = run("dpkg-query", ["-L", "obs-studio"])
   .split("\n")
   .find((file) => path.basename(file) === "obs-ffmpeg-mux");
if (!mux) throw new Error("The pinned OBS package has no mux helper");
await copyFile(mux, path.join(runtime, "obs-ffmpeg-mux"));
const libraryRoot = `/usr/lib/${process.arch === "arm64" ? "aarch64" : "x86_64"}-linux-gnu`;
const modules = ["linux-capture", "linux-pulseaudio", "linux-pipewire", "obs-ffmpeg", ...(process.arch === "x64" ? ["obs-nvenc"] : []), "obs-x264"];
const initialFiles = [path.join(runtime, "acroclip-recorder"), path.join(runtime, "acroclip-notifier"), mux, path.join(libraryRoot, "libobs-opengl.so")];
await copyFile(path.join(libraryRoot, "libobs-opengl.so"), path.join(runtime, "lib", "libobs-opengl.so"));
for (const name of modules) {
   const module = name === "linux-pipewire" ? waylandModule : path.join(libraryRoot, "obs-plugins", `${name}.so`);
   await copyFile(module, path.join(runtime, "obs-plugins", `${name}.so`));
   initialFiles.push(module);
   const data = path.join("/usr/share/obs/obs-plugins", name);
   if (existsSync(data))
      await cp(data, path.join(runtime, "data/obs-plugins", name), { recursive: true, filter: (file) => path.basename(file) !== ".gitkeep" });
}
await cp("/usr/share/obs/libobs", path.join(runtime, "data/libobs"), { recursive: true });
const recorded: Array<{ path: string; sha256: string; package: string }> = [];
const libraries = new Set<string>();
for (const input of initialFiles) {
   const result = run("ldd", [input]);
   if (result.includes("not found")) throw new Error(`Missing ELF dependency for ${input}\n${result}`);
   for (const line of result.split("\n")) {
      const match = /^\s*(\S+) => (\/\S+)/.exec(line);
      if (!match?.[1] || !match[2]) continue;
      // The loader, C runtime, and host GPU/display dependencies belong to the OS.
      // Mesa can require newer Wayland client symbols than the build distro has.
      // Bundling an older client breaks even X11 EGL when Mesa loads its vendor.
      if (/^(?:libc\.so|libm\.so|libpthread\.so|libdl\.so|librt\.so|libGL|libEGL|libOpenGL|libcuda|libnvidia|libwayland-client\.so)/.test(match[1])) continue;
      if (libraries.has(match[1])) continue;
      libraries.add(match[1]);
      await copyFile(match[2], path.join(runtime, "lib", match[1]));
      const actual = await realpath(match[2]);
      const owner = run("dpkg-query", ["-S", actual]).trim().split(": ")[0]!;
      const sourcePackage = run("dpkg-query", ["-W", "-f=${source:Package} ${source:Version}", owner]).trim();
      recorded.push({
         path: `lib/${match[1]}`,
         sha256: createHash("sha256")
            .update(await readFile(actual))
            .digest("hex"),
         package: sourcePackage,
      });
   }
}
const sourceFiles = [
   "native/notifications/linux.cpp",
   "native/notifications/CMakeLists.txt",
   "native/notifications/protocols/wlr-layer-shell-unstable-v1.xml",
   "native/notifications/protocols/xdg-shell.xml",
   "native/notifications/protocols/viewporter.xml",
   "native/notifications/protocols/fractional-scale-v1.xml",
   "native/vendor/json.hpp",
   "native/recorder.cpp",
   "native/clip-writer.cpp",
   "native/clip-writer.hpp",
   "native/clip-tags.hpp",
   "native/audio-filters.cpp",
   "native/audio-filters.hpp",
   "native/x11-compat.cpp",
   "native/x11-compat.hpp",
   "native/linux-app-audio.cpp",
   "native/linux-app-audio.hpp",
   "native/linux-device-audio.cpp",
   "native/linux-device-audio.hpp",
   "native/linux-process.cpp",
   "native/linux-process.hpp",
   "native/wayland/platform.cpp",
   "native/wayland/platform.hpp",
   "native/wayland/CMakeLists.txt",
   "native/wayland/obs-pipewire-health.patch",
   "scripts/build-wayland-module.py",
   "native/CMakeLists.txt",
   "scripts/build-native-linux.ts",
];
await writeFile(
   path.join(runtime, "provenance.json"),
   JSON.stringify(
      {
         obsVersion: version,
         packageVersion,
         sourceCommit: process.arch === "arm64" ? "144599fbff18e348652ccadfc3ca08794a03d970" : "7546be7266dde276d82d4681fe1ab4fd8e32cf2b",
         source: `https://github.com/obsproject/obs-studio/tree/${process.arch === "arm64" ? "144599fbff18e348652ccadfc3ca08794a03d970" : "7546be7266dde276d82d4681fe1ab4fd8e32cf2b"}`,
         repository: process.arch === "arm64" ? "https://ports.ubuntu.com/ubuntu-ports/" : "https://ppa.launchpadcontent.net/obsproject/obs-studio/ubuntu/",
         platform: `Ubuntu 24.04 ${process.arch}, X11, Wayland screen portal and exact XWayland application capture`,
         waylandModule: waylandProvenance,
         modules,
         build: "scripts/build-native-linux.ts",
         recorder: {
            path: "acroclip-recorder",
            sha256: createHash("sha256")
               .update(await readFile(path.join(runtime, "acroclip-recorder")))
               .digest("hex"),
            size: (await stat(path.join(runtime, "acroclip-recorder"))).size,
         },
         notifier: {
            path: "acroclip-notifier",
            sha256: createHash("sha256")
               .update(await readFile(path.join(runtime, "acroclip-notifier")))
               .digest("hex"),
            size: (await stat(path.join(runtime, "acroclip-notifier"))).size,
         },
         libraries: recorded,
         sourceHashes: Object.fromEntries(
            await Promise.all(
               sourceFiles.map(async (file) => [
                  file,
                  createHash("sha256")
                     .update(await readFile(path.join(root, file)))
                     .digest("hex"),
               ])
            )
         ),
         limitations: [
            "Native Wayland application capture unavailable; XWayland applications use exact-window CPU compatibility capture",
            "Exact-window CPU compatibility capture can increase recording cost",
            "Corresponding Ubuntu dependency sources must be collected before public binary distribution",
         ],
      },
      null,
      2
   )
);
await cp("/usr/share/doc/obs-studio/copyright", path.join(runtime, "LICENSE-OBS"));
await copyFile(path.join(root, ".cache/wayland-patched-source/COPYING"), path.join(runtime, "COPYING-OBS"));
console.log(`Built Linux X11/Wayland/PulseAudio recorder against exact OBS ${version}, staged ${libraries.size} ELF dependencies. ${runtime}`);
