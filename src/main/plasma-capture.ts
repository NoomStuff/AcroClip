import { lstat, mkdir, readFile, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import { xdgDirectory } from "./startup";

/** native/wayland/plasma.cpp looks for this name too, to know when KWin may not have read it yet. */
export const plasmaEntryName = "dev.acroclip.app.recorder.desktop";
const interfaces = "zkde_screencast_unstable_v1,org_kde_plasma_window_management";

/**
 * An Exec line as KWin reads it, which is not how a launcher does. It splits the line with
 * QProcess::splitCommand, where only double quotes mean something and three in a row are one
 * literal quote, and compares the first word with the program's path. The desktop file format
 * itself still unescapes backslashes.
 */
export function kwinExec(executable: string): string {
   if (!isAbsolute(executable) || /[\r\n\0]/.test(executable)) throw new Error("The recorder path can't be used for desktop integration.");
   return `"${executable.replaceAll("\\", "\\\\").replaceAll("\t", "\\t").replaceAll('"', '"""')}"`;
}
export function plasmaEntry(executable: string): string {
   return `[Desktop Entry]\nType=Application\nName=AcroClip recorder\nExec=${kwinExec(executable)}\nNoDisplay=true\nTerminal=false\nX-KDE-Wayland-Interfaces=${interfaces}\n`;
}

/** Null when there is nothing at the path, or something that isn't a link. */
async function linkTarget(file: string): Promise<string | null> {
   try {
      return (await lstat(file)).isSymbolicLink() ? await readlink(file) : null;
   } catch {
      return null;
   }
}
/** Replaces a file in one step, so KWin never reads half of it. */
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

/**
 * Lets the recorder list and capture screens and windows on Plasma without the portal's picker.
 * KWin only offers that to a program named by a desktop entry that asks for it.
 *
 * An AppImage mounts somewhere else on every launch, and KWin can take over a second to notice a
 * changed entry. KWin compares the resolved path, so the entry names a link with a fixed path and
 * only the link moves. The entry is written once and stays. Call this before every recorder start.
 *
 * Resolves to whether the entry is in place. Without it the recorder uses the portal.
 */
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
