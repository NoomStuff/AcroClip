import { chmod, copyFile, cp, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { newestGlibc, readElfVersions, runtimeLibraryManifest, type RuntimeLibraryManifest } from "../src/main/linux-libraries";
import { classifyLibraries, libraryClass } from "./linux-library-policy";

const version = "32.2.0";
const packageVersion = "32.2.0-0obsproject1~noble";
const root = process.cwd();
const runtime = path.resolve(process.env["ACROCLIP_RECORDER_STAGE"] ?? "resources/recorder");
if (runtime !== path.join(root, "resources", "recorder") && !runtime.startsWith(path.join(root, ".cache") + path.sep))
   throw new Error("Linux recorder staging must remain inside resources/recorder or the workspace .cache directory");
const run = (command: string, args: string[]): string => {
   const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
   if (result.status !== 0) throw new Error(`${command} failed\n${result.stdout}\n${result.stderr}`);
   return result.stdout;
};
if (process.platform !== "linux" || process.arch !== "x64") throw new Error("This backend supports Linux x64 only");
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
const packageFiles = run("dpkg-query", ["-L", "obs-studio"]).split("\n");
const helper = (name: string) => {
   const file = packageFiles.find((entry) => path.basename(entry) === name);
   if (!file) throw new Error(`The pinned OBS package has no ${name} helper`);
   return file;
};
// libOBS starts its helpers from the recorder's own directory (dirname of /proc/self/exe).
// obs-nvenc runs obs-nvenc-test before it registers any NVENC encoder.
const helpers = ["obs-ffmpeg-mux", "obs-nvenc-test"].map((name) => ({ name, file: helper(name) }));
for (const { name, file } of helpers) await copyFile(file, path.join(runtime, name));
const libraryRoot = "/usr/lib/x86_64-linux-gnu";
const modules = ["linux-capture", "linux-pulseaudio", "linux-pipewire", "obs-ffmpeg", "obs-nvenc", "obs-x264"];
const initialFiles = [
   path.join(runtime, "acroclip-recorder"),
   path.join(runtime, "acroclip-notifier"),
   ...helpers.map(({ file }) => file),
   path.join(libraryRoot, "libobs-opengl.so"),
];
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
/** The sonames ldd resolves for a file, transitively, with the files they resolve to. */
const resolved = (file: string) => {
   const result = run("ldd", [file]);
   if (result.includes("not found")) throw new Error(`Missing ELF dependency for ${file}\n${result}`);
   return [...result.matchAll(/^\s*(\S+) => (\/\S+)/gm)].map((match) => ({ soname: match[1]!, file: match[2]! }));
};
const closure = new Map<string, string>();
for (const input of initialFiles)
   for (const { soname, file } of resolved(input)) if (libraryClass(soname) !== "system" && !closure.has(soname)) closure.set(soname, file);
const classes = classifyLibraries(new Map([...closure].map(([soname, file]) => [soname, resolved(file).map((dependency) => dependency.soname)])));
const recorded: Array<{ path: string; sha256: string; package: string }> = [];
const staged = new Map<string, { class: "host" | "bundled"; directory: string }>();
for (const [soname, file] of closure) {
   const kind = classes.get(soname) === "host" ? "host" : "bundled";
   const directory = kind === "host" ? `lib/fallback/${soname}` : "lib";
   await mkdir(path.join(runtime, directory), { recursive: true });
   await copyFile(file, path.join(runtime, directory, soname));
   staged.set(soname, { class: kind, directory });
   const actual = await realpath(file);
   const owner = run("dpkg-query", ["-S", actual]).trim().split(": ")[0]!;
   const sourcePackage = run("dpkg-query", ["-W", "-f=${source:Package} ${source:Version}", owner]).trim();
   recorded.push({
      path: `${directory}/${soname}`,
      sha256: createHash("sha256")
         .update(await readFile(actual))
         .digest("hex"),
      package: sourcePackage,
   });
}
staged.set("libobs-opengl.so", { class: "bundled", directory: "lib" });
// Every shipped ELF object, so the manifest knows each version tag any of them needs.
const elfFiles = [
   "acroclip-recorder",
   ...helpers.map(({ name }) => name),
   ...modules.map((name) => `obs-plugins/${name}.so`),
   ...[...staged].map(([soname, { directory }]) => `${directory}/${soname}`),
];
const versions = new Map(
   elfFiles.map((file) => {
      const result = readElfVersions(path.join(runtime, file));
      if (!result) throw new Error(`Could not read ELF versions from ${file}`);
      return [file, result] as const;
   })
);
const machine = 62;
const needs = new Map<string, Set<string>>();
for (const result of versions.values()) {
   if (result.machine !== machine) throw new Error("A staged ELF object has another architecture");
   for (const [soname, tags] of Object.entries(result.needs)) for (const tag of tags) (needs.get(soname) ?? needs.set(soname, new Set()).get(soname)!).add(tag);
}
const glibc = newestGlibc([...needs.values()].flatMap((tags) => [...tags]));
if (!glibc) throw new Error("No staged ELF object names a glibc version");
const manifest: RuntimeLibraryManifest = {
   version: 1,
   machine,
   glibc,
   libraries: [...staged]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([soname, { class: kind, directory }]) => ({
         soname,
         class: kind,
         directory,
         defines: [...versions.get(`${directory}/${soname}`)!.defines].sort(),
         needs: [...(needs.get(soname) ?? [])].sort(),
      })),
};
await writeFile(path.join(runtime, runtimeLibraryManifest), `${JSON.stringify(manifest, null, 1)}\n`);
const sourceFiles = [
   "native/notifications/linux.cpp",
   "native/notifications/shortcuts.cpp",
   "native/notifications/shortcuts.hpp",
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
   "native/clip-timing.hpp",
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
   "native/wayland/direct.hpp",
   "native/wayland/plasma.cpp",
   "native/wayland/protocols/plasma-window-management.xml",
   "native/wayland/protocols/xdg-output-unstable-v1.xml",
   "native/wayland/protocols/zkde-screencast-unstable-v1.xml",
   "native/wayland/direct.cpp",
   "native/wayland/image-copy.cpp",
   "native/wayland/compositor-windows.cpp",
   "native/wayland/compositor-windows.hpp",
   "native/wayland/protocols/ext-foreign-toplevel-list-v1.xml",
   "native/wayland/protocols/ext-image-capture-source-v1.xml",
   "native/wayland/protocols/ext-image-copy-capture-v1.xml",
   "native/wayland/protocols/linux-dmabuf-v1.xml",
   "native/wayland/platform.cpp",
   "native/wayland/platform.hpp",
   "native/wayland/CMakeLists.txt",
   "native/wayland/obs-pipewire-health.patch",
   "scripts/build-wayland-module.py",
   "native/CMakeLists.txt",
   "scripts/build-native-linux.ts",
   "scripts/linux-library-policy.ts",
   "src/main/linux-libraries.ts",
];
await writeFile(
   path.join(runtime, "provenance.json"),
   JSON.stringify(
      {
         obsVersion: version,
         packageVersion,
         sourceCommit: "7546be7266dde276d82d4681fe1ab4fd8e32cf2b",
         source: "https://github.com/obsproject/obs-studio/tree/7546be7266dde276d82d4681fe1ab4fd8e32cf2b",
         repository: "https://ppa.launchpadcontent.net/obsproject/obs-studio/ubuntu/",
         platform: `Ubuntu 24.04 x64, X11, Wayland screen portal and exact XWayland application capture`,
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
         helpers: helpers.map(({ name }) => name),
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
            "Native Wayland application capture unavailable; XWayland applications use exact-window compatibility capture",
            "Exact-window capture falls back to CPU copies when the window cannot be imported, which increases recording cost",
            "Corresponding Ubuntu dependency sources must be collected before public binary distribution",
         ],
      },
      null,
      2
   )
);
await cp("/usr/share/doc/obs-studio/copyright", path.join(runtime, "LICENSE-OBS"));
await copyFile(path.join(root, ".cache/wayland-patched-source/COPYING"), path.join(runtime, "COPYING-OBS"));
console.log(
   `Built Linux X11/Wayland/PulseAudio recorder against exact OBS ${version}, staged ${closure.size} ELF dependencies, ${manifest.libraries.filter((library) => library.class === "host").length} of them only for hosts that lack a compatible copy. ${runtime}`
);
