import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// Arguments that name a path the call creates, changes or removes.
const writeTargets: Record<string, readonly number[]> = {
   appendFile: [0],
   chmod: [0],
   chown: [0],
   copyFile: [1],
   cp: [1],
   createWriteStream: [0],
   lchmod: [0],
   lchown: [0],
   link: [0, 1],
   lutimes: [0],
   mkdir: [0],
   mkdtemp: [0],
   rename: [0, 1],
   rm: [0],
   rmdir: [0],
   symlink: [0, 1],
   truncate: [0],
   unlink: [0],
   utimes: [0],
   writeFile: [0],
};
const spawners = ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"] as const;
const writeFlags = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_TRUNC;
const realpath = fs.realpathSync.native;

export function writesOnOpen(flags: unknown): boolean {
   if (typeof flags === "number") return (flags & writeFlags) !== 0;
   return typeof flags === "string" && /[wa+]/.test(flags);
}

function toPath(target: unknown): string | undefined {
   if (typeof target === "string") return target;
   if (target instanceof URL) return fileURLToPath(target);
   if (Buffer.isBuffer(target)) return target.toString();
   return undefined;
}

// Resolves links on the part of the path that exists, so a link inside the copy can't lead a write out of it.
export function resolveTarget(path: string): string {
   let current = resolve(path);
   const rest: string[] = [];
   for (;;) {
      try {
         return join(realpath(current), ...rest.reverse());
      } catch {
         const parent = dirname(current);
         if (parent === current) return resolve(path);
         rest.push(basename(current));
         current = parent;
      }
   }
}

export function inside(root: string, path: string): boolean {
   const rel = relative(root, path);
   return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function mentionsOriginal(values: readonly unknown[], originals: readonly string[]): string | undefined {
   const key = (value: string) => (process.platform === "win32" ? value.replaceAll("/", "\\").toLowerCase() : value);
   const roots = originals.map(key);
   for (const value of values) {
      if (typeof value !== "string") continue;
      const text = key(value);
      if (roots.some((root) => text.includes(root))) return value;
   }
   return undefined;
}

type Callable = (...args: unknown[]) => unknown;

// Every write through Node's fs must resolve inside the copy, and no child process may be handed a path into the originals.
export function guardRealCopy(rootPath: string, originals: readonly string[], electronShell?: { trashItem: (path: string) => Promise<void> }): void {
   const root = realpath(resolve(rootPath));
   const refusals = join(root, "refused-writes.log");
   const appendRefusal = fs.appendFileSync;
   const refuse = (call: string, target: string): Error => {
      const message = `Real-copy mode refused ${call} on ${target}, which is outside the copy at ${root}.`;
      console.error(message);
      try {
         appendRefusal(refusals, `${new Date().toISOString()} ${call} ${target}\n`);
      } catch {
         // The refusal itself still stops the write.
      }
      return Object.assign(new Error(message), { code: "EACCES" });
   };
   const check = (call: string, target: unknown): void => {
      const path = toPath(target);
      if (path === undefined) return;
      const resolved = resolveTarget(path);
      if (!inside(root, resolved)) throw refuse(call, resolved);
   };
   const wrap = (host: Record<string, unknown>, name: string, inspect: (args: unknown[]) => void, style: "callback" | "promise" | "sync") => {
      const original = host[name];
      if (typeof original !== "function") return;
      const guarded = (target: Callable, targetStyle: typeof style) =>
         function (this: unknown, ...args: unknown[]) {
            try {
               inspect(args);
            } catch (error) {
               const callback = args.at(-1);
               if (targetStyle === "callback" && typeof callback === "function") {
                  process.nextTick(() => (callback as Callable)(error));
                  return undefined;
               }
               if (targetStyle === "promise") return Promise.reject(error);
               throw error;
            }
            return target.apply(this, args);
         };
      const replacement: Callable & { [promisify.custom]?: Callable } = guarded(original as Callable, style);
      // execFile and exec promisify to { stdout, stderr } through this hook, which a plain wrapper would drop.
      const custom = (original as { [promisify.custom]?: unknown })[promisify.custom];
      if (typeof custom === "function") replacement[promisify.custom] = guarded(custom as Callable, "promise");
      host[name] = replacement;
   };
   const fsHost = fs as unknown as Record<string, unknown>;
   const promises = fs.promises as unknown as Record<string, unknown>;
   for (const [name, indexes] of Object.entries(writeTargets)) {
      const inspect = (args: unknown[]) => indexes.forEach((index) => check(name, args[index]));
      wrap(fsHost, name, inspect, name === "createWriteStream" ? "sync" : "callback");
      wrap(fsHost, `${name}Sync`, inspect, "sync");
      wrap(promises, name, inspect, "promise");
   }
   const inspectOpen = (args: unknown[]) => {
      if (writesOnOpen(args[1])) check("open", args[0]);
   };
   wrap(fsHost, "open", inspectOpen, "callback");
   wrap(fsHost, "openSync", inspectOpen, "sync");
   wrap(promises, "open", inspectOpen, "promise");
   const processHost = childProcess as unknown as Record<string, unknown>;
   for (const name of spawners)
      wrap(
         processHost,
         name,
         (args) => {
            const cwd = args.find((arg): arg is { cwd?: unknown } => typeof arg === "object" && arg !== null && !Array.isArray(arg))?.cwd;
            const mentioned = mentionsOriginal([args[0], ...(Array.isArray(args[1]) ? args[1] : []), cwd instanceof URL ? cwd.pathname : cwd], originals);
            if (mentioned) throw refuse(name, mentioned);
         },
         "sync"
      );
   if (electronShell) {
      const trashItem = electronShell.trashItem.bind(electronShell);
      electronShell.trashItem = async (path) => {
         check("trashItem", path);
         await trashItem(path);
      };
   }
   syncBuiltinESMExports();
   console.log(`Real-copy mode: writes are limited to ${root}.`);
}
