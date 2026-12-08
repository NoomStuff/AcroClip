import { existsSync, readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { z } from "zod";
import { compareVersions, readElfVersions, runtimeLibraryManifest, type ElfVersions, type RuntimeLibraryManifest } from "./linux-libraries";

export type FallbackReason = "missing" | "older" | "dependency";

export interface LibraryResolution {
   readonly host: ReadonlyMap<string, string>;
   readonly fallbacks: ReadonlyMap<string, FallbackReason>;
   readonly directories: readonly string[];
}

export interface HostLibraries {
   readonly directories: readonly string[];
   readonly versions: (file: string) => ElfVersions | undefined;
}

// The host copy wins only when it defines every version tag the shipped binaries need. A host copy
// whose own dependencies lack tags from our copy would fail to load, so ours loads instead.
export function resolveRuntimeLibraries(manifest: RuntimeLibraryManifest, system: HostLibraries): LibraryResolution {
   const chosen = new Map<string, { file: string; versions: ElfVersions }>();
   const fallbacks = new Map<string, FallbackReason>();
   const libraries = new Map(manifest.libraries.map((library) => [library.soname, library]));
   for (const library of manifest.libraries) {
      if (library.class !== "host") continue;
      let found: { file: string; versions: ElfVersions } | undefined;
      for (const directory of system.directories) {
         const file = posix.join(directory, library.soname);
         const versions = system.versions(file);
         // A multilib distro keeps 32-bit copies under the same name in another directory.
         if (versions?.machine === manifest.machine) {
            found = { file, versions };
            break;
         }
      }
      if (!found) fallbacks.set(library.soname, "missing");
      else if (!library.needs.every((tag) => found.versions.defines.includes(tag))) fallbacks.set(library.soname, "older");
      else chosen.set(library.soname, found);
   }
   for (let changed = true; changed;) {
      changed = false;
      for (const [soname, { versions }] of chosen)
         for (const [dependency, tags] of Object.entries(versions.needs)) {
            const ours = libraries.get(dependency);
            if (!ours || chosen.has(dependency) || tags.every((tag) => ours.defines.includes(tag))) continue;
            chosen.delete(soname);
            fallbacks.set(soname, "dependency");
            changed = true;
            break;
         }
   }
   const directories = new Set<string>();
   for (const library of manifest.libraries) if (library.class === "bundled" || fallbacks.has(library.soname)) directories.add(library.directory);
   return { host: new Map([...chosen].map(([soname, { file }]) => [soname, file])), fallbacks, directories: [...directories] };
}

export function hostLibraryDirectories(
   architecture: string,
   readText: (file: string) => string | undefined,
   list: (directory: string) => readonly string[]
): string[] {
   const triplet = architecture === "arm64" ? "aarch64-linux-gnu" : "x86_64-linux-gnu";
   const result = [`/usr/lib/${triplet}`, `/lib/${triplet}`, "/usr/lib64", "/lib64", "/usr/lib", "/lib"];
   const seen = new Set<string>();
   const read = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const raw of (readText(file) ?? "").split("\n")) {
         const line = raw.replace(/#.*/, "").trim();
         const include = /^include\s+(\S+)$/.exec(line);
         if (include?.[1]) {
            const pattern = posix.isAbsolute(include[1]) ? include[1] : posix.join(posix.dirname(file), include[1]);
            const name = new RegExp(
               `^${posix
                  .basename(pattern)
                  .replace(/[.+^${}()|[\]\\]/g, "\\$&")
                  .replace(/\*/g, ".*")
                  .replace(/\?/g, ".")}$`
            );
            for (const entry of [...list(posix.dirname(pattern))].sort()) if (name.test(entry)) read(posix.join(posix.dirname(pattern), entry));
         } else if (line.startsWith("/")) result.push(line.replace(/=.*$/, ""));
      }
   };
   read("/etc/ld.so.conf");
   return [...new Set(result)];
}

const driverDirectories = [
   "/usr/lib/x86_64-linux-gnu/dri",
   "/usr/lib/aarch64-linux-gnu/dri",
   "/usr/lib64/dri-freeworld",
   "/usr/lib64/dri",
   "/usr/lib/dri",
   "/usr/local/lib/dri",
];

export function linuxRecorderRuntime(
   root: string,
   environment: NodeJS.ProcessEnv = process.env,
   architecture: string = process.arch,
   manifest: RuntimeLibraryManifest | undefined = readManifest(root),
   system: HostLibraries = {
      directories: hostLibraryDirectories(
         architecture,
         (file) => {
            try {
               return readFileSync(file, "utf8");
            } catch {
               return undefined;
            }
         },
         (directory) => {
            try {
               return readdirSync(directory);
            } catch {
               return [];
            }
         }
      ),
      versions: (file) => (existsSync(file) ? readElfVersions(file) : undefined),
   }
): { environment: NodeJS.ProcessEnv; resolution: LibraryResolution | undefined } {
   // Runtimes staged before runtime-libraries.json existed keep every library in lib/.
   const resolution = manifest ? resolveRuntimeLibraries(manifest, system) : undefined;
   const directories = resolution ? resolution.directories.map((directory) => posix.join(root, directory)) : [posix.join(root, "lib")];
   // LD_LIBRARY_PATH reaches the helper processes too. Unlike a preload, it only names directories, so host processes still find their own libraries first.
   const result: NodeJS.ProcessEnv = { ...environment, LD_LIBRARY_PATH: [...directories, ...inheritedLibraryPath(environment)].join(":") };
   // Only our libva gets a search path: Ubuntu keeps its drivers in one directory and the host libva knows its own.
   if (resolution?.fallbacks.has("libva.so.2") && !environment["LIBVA_DRIVERS_PATH"]) result["LIBVA_DRIVERS_PATH"] = driverDirectories.join(":");
   if (resolution?.fallbacks.size)
      result["ACROCLIP_LIBRARY_FALLBACKS"] = [...resolution.fallbacks].map(([soname, reason]) => `${soname} (${reason})`).join(", ");
   else delete result["ACROCLIP_LIBRARY_FALLBACKS"];
   return { environment: result, resolution };
}

// Drops the AppImage usr/lib, which AppRun puts first. Electron libraries there would shadow the host copies.
function inheritedLibraryPath(environment: NodeJS.ProcessEnv): string[] {
   const entries = (environment["LD_LIBRARY_PATH"] ?? "").split(":").filter(Boolean);
   const root = environment["APPDIR"];
   if (!root || !posix.isAbsolute(root) || posix.normalize(root) === "/") return entries;
   const mount = posix.normalize(root).replace(/\/$/, "");
   return entries.filter((entry) => {
      const normalized = posix.normalize(entry);
      return normalized !== mount && !normalized.startsWith(`${mount}/`);
   });
}

export function hostGlibc(): string | undefined {
   const header = (process.report.getReport() as { header?: { glibcVersionRuntime?: unknown } }).header;
   return typeof header?.glibcVersionRuntime === "string" ? header.glibcVersionRuntime : undefined;
}

// The recorder is built on Ubuntu 24.04, so an older glibc fails with an error nobody can act on.
export function glibcProblem(
   root: string,
   host: string | null = hostGlibc() ?? null,
   manifest: RuntimeLibraryManifest | undefined = readManifest(root)
): string | undefined {
   const needed = manifest?.glibc;
   if (!needed) return undefined;
   if (!host) return `Capture needs a Linux system with glibc ${needed} or newer, like Ubuntu 24.04, Linux Mint 22, Debian 13 or Fedora 39.`;
   if (compareVersions(host, needed) >= 0) return undefined;
   return `Capture needs glibc ${needed} or newer, and this system has ${host}. Ubuntu 24.04, Linux Mint 22, Debian 13, Fedora 39 and later releases work.`;
}

export function linuxRecorderEnvironment(root: string, environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
   return linuxRecorderRuntime(root, environment).environment;
}

function readManifest(root: string): RuntimeLibraryManifest | undefined {
   let text: string;
   try {
      text = readFileSync(posix.join(root, runtimeLibraryManifest), "utf8");
   } catch {
      return undefined;
   }
   return manifestSchema.parse(JSON.parse(text));
}

const relativeDirectory = z.string().refine((directory) => !posix.isAbsolute(directory) && !directory.split("/").includes(".."));
const manifestSchema = z.object({
   version: z.literal(1),
   machine: z.number().int(),
   glibc: z
      .string()
      .regex(/^\d+(\.\d+)+$/)
      .optional(),
   libraries: z.array(
      z.object({
         soname: z.string().min(1),
         class: z.enum(["host", "bundled"]),
         directory: relativeDirectory,
         defines: z.array(z.string()),
         needs: z.array(z.string()),
      })
   ),
}) satisfies z.ZodType<RuntimeLibraryManifest>;
