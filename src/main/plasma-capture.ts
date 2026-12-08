import { lstat, mkdir, readFile, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import { xdgDirectory } from "./startup";

// native/wayland/plasma.cpp matches this name to know when KWin may not have read it yet.
export const plasmaEntryName = "dev.acroclip.app.recorder.desktop";
const interfaces = "zkde_screencast_unstable_v1,org_kde_plasma_window_management";

// KWin reads Exec with QProcess::splitCommand, not launcher rules, and compares its first word with the program path.
export function kwinExec(executable: string): string {
   if (!isAbsolute(executable) || /[\r\n\0]/.test(executable)) throw new Error("The recorder path can't be used for desktop integration.");
   return `"${executable.replaceAll("\\", "\\\\").replaceAll("\t", "\\t").replaceAll('"', '"""')}"`;
}
export function plasmaEntry(executable: string): string {
   return `[Desktop Entry]\nType=Application\nName=AcroClip recorder\nExec=${kwinExec(executable)}\nNoDisplay=true\nTerminal=false\nX-KDE-Wayland-Interfaces=${interfaces}\n`;
}

async function linkTarget(file: string): Promise<string | null> {
   try {
      return (await lstat(file)).isSymbolicLink() ? await readlink(file) : null;
   } catch {
      return null;
   }
}
async function replace(file: string, create: (temporary: string) => Promise<void>): Promise<void> {
   await mkdir(dirname(file), { recursive: true });
   const temporary = join(dirname(file), `.${basename(file)}.${randomUUID()}.tmp`);
   try {
      await create(temporary);
      await rename(temporary, file);
   } finally {
      await rm(temporary, { force: true });
   }
}

// KWin compares resolved paths, so the desktop entry names a fixed link that moves with each AppImage mount.
export async function allowPlasmaCapture(recorderPath: string, environment: NodeJS.ProcessEnv = process.env, home: string = homedir()): Promise<boolean> {
   if (!(environment["XDG_CURRENT_DESKTOP"] ?? "").split(":").includes("KDE")) return false;
   const runtime = environment["XDG_RUNTIME_DIR"];
   if (!runtime || !isAbsolute(runtime) || !isAbsolute(recorderPath)) return false;
   const link = join(runtime, "acroclip", "recorder");
   const entry = join(xdgDirectory(environment["XDG_DATA_HOME"], join(home, ".local", "share")), "applications", plasmaEntryName);
   try {
      const content = plasmaEntry(link);
      if ((await linkTarget(link)) !== recorderPath) await replace(link, (temporary) => symlink(recorderPath, temporary));
      const current = await readFile(entry, "utf8").catch(() => null);
      if (current !== content) await replace(entry, (temporary) => writeFile(temporary, content, { flag: "wx", mode: 0o644 }));
      return true;
   } catch {
      return false;
   }
}
