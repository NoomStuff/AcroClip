import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";

export function desktopExec(executable: string, args: string[]): string {
   const quote = (value: string) => {
      if (/[\r\n\0]/.test(value)) throw new Error("The app path can't be used for desktop integration.");
      // Desktop string decoding precedes Exec argument decoding.
      const argument = value.replaceAll("%", "%%").replace(/[\\"`$]/g, "\\$&");
      return `"${argument.replaceAll("\\", "\\\\").replaceAll("\t", "\\t")}"`;
   };
   // GLib validates the executable before expanding %% in Exec. Keep a fixed
   // executable in that case, and pass the real path as a literal argument.
   // The shell evaluates only this static command, never the supplied path.
   const command = executable.includes("%") ? ["/bin/sh", "-c", 'exec "$@"', "acroclip", executable, ...args] : [executable, ...args];
   return command.map(quote).join(" ");
}
export function xdgDirectory(configured: string | undefined, fallback: string): string {
   return configured && isAbsolute(configured) ? configured : fallback;
}
export const linuxDesktopName = "dev.acroclip.app.desktop";
const managedMarker = "X-AcroClip-Managed=true";
/** Whether the user's entry is missing or one AcroClip wrote, so AcroClip may replace or remove it. */
function ownsDesktopEntry(file: string): boolean | "missing" {
   try {
      return readFileSync(file, "utf8").split(/\r?\n/).includes(managedMarker);
   } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return "missing";
      throw error;
   }
}
/**
 * The desktop entry the portals know AcroClip by. Chromium introduces itself to the portal as soon as
 * it connects to D-Bus, and a first launch without the entry is refused every global shortcut until
 * the next one. Synchronous, so it exists before that.
 */
export function linuxDesktopIdentity(dataDirectory: string, executable: string, icon: string): void {
   const directory = join(dataDirectory, "applications");
   const file = join(directory, linuxDesktopName);
   if (!ownsDesktopEntry(file)) return;
   if (/[\r\n\0]/.test(executable) || /[\r\n\0]/.test(icon)) throw new Error("The app path can't be used for desktop integration.");
   mkdirSync(directory, { recursive: true });
   const icons = join(dataDirectory, "icons", "hicolor", "256x256", "apps");
   mkdirSync(icons, { recursive: true });
   copyFileSync(icon, join(icons, "dev.acroclip.app.png"));
   const temporary = join(directory, `.${linuxDesktopName}.${randomUUID()}.tmp`);
   try {
      writeFileSync(
         temporary,
         `[Desktop Entry]\nType=Application\nName=AcroClip\nExec=${desktopExec(executable, [])}\nIcon=dev.acroclip.app\nTerminal=false\nCategories=AudioVideo;\nStartupWMClass=dev.acroclip.app\n${managedMarker}\n`,
         { flag: "wx" }
      );
      renameSync(temporary, file);
   } finally {
      rmSync(temporary, { force: true });
   }
}
/**
 * Docks find a window's icon through the entry named after its app ID. A development run gets a
 * hidden one when neither a package nor an AppImage has installed AcroClip, and leaves theirs alone.
 */
export function linuxDevelopmentDesktopIdentity(dataDirectories: readonly string[], executable: string, args: string[], icon: string): void {
   const [own, ...system] = dataDirectories;
   if (!own || [own, ...system].some((directory) => ownsDesktopEntry(join(directory, "applications", linuxDesktopName)) !== "missing")) return;
   if (/[\r\n\0]/.test(icon)) throw new Error("The app path can't be used for desktop integration.");
   const directory = join(own, "applications");
   mkdirSync(directory, { recursive: true });
   writeFileSync(
      join(directory, linuxDesktopName),
      `[Desktop Entry]\nType=Application\nName=AcroClip (development)\nExec=${desktopExec(executable, args)}\nIcon=${icon}\nNoDisplay=true\nTerminal=false\nStartupWMClass=dev.acroclip.app\n${managedMarker}\n`,
      { flag: "wx" }
   );
}
/**
 * A distro package installs its own entry under /usr/share. The user's copy from an earlier AppImage
 * would shadow it and start the old AppImage, and one written for /opt would outlive an uninstall.
 */
export function removeLinuxDesktopIdentity(dataDirectory: string): void {
   const file = join(dataDirectory, "applications", linuxDesktopName);
   if (ownsDesktopEntry(file) !== true) return;
   rmSync(file, { force: true });
   rmSync(join(dataDirectory, "icons", "hicolor", "256x256", "apps", "dev.acroclip.app.png"), { force: true });
}
/** A systemd ExecStart line. systemd expands % specifiers and $ variables even inside quotes. */
export function systemdExec(executable: string, args: string[]): string {
   return [executable, ...args]
      .map((value) => {
         if (/[\r\n\0]/.test(value)) throw new Error("The app path can't be used for desktop integration.");
         return `"${value.replace(/[\\"]/g, "\\$&").replaceAll("%", "%%").replaceAll("$", "$$$$")}"`;
      })
      .join(" ");
}

/**
 * Who starts login items in this session. "xdg" desktops read ~/.config/autostart. Compositors such
 * as Hyprland and sway don't, unless a session manager like uwsm runs systemd's XDG autostart
 * target. When they do start graphical-session.target, a systemd user unit can stand in. "none"
 * means nothing would start AcroClip at login.
 */
export type LinuxAutostart = "xdg" | "systemd" | "none";
/** Compositors that never read ~/.config/autostart on their own. */
const bareCompositors = new Set(["hyprland", "sway", "niri", "river", "wayfire", "dwl", "labwc", "mango", "cosmic-comp"]);
export function linuxAutostart(environment: NodeJS.ProcessEnv, active: (unit: string) => boolean): LinuxAutostart {
   if (active("xdg-desktop-autostart.target")) return "xdg";
   const desktops = (environment["XDG_CURRENT_DESKTOP"] ?? "").toLowerCase().split(":");
   // Full desktops like XFCE and Cinnamon run autostart entries themselves, without systemd.
   if (!desktops.some((desktop) => bareCompositors.has(desktop))) return "xdg";
   return active("graphical-session.target") ? "systemd" : "none";
}

const unitName = "acroclip.service";
/**
 * Starts AcroClip at login. The autostart entry is always written, since a desktop that reads it
 * is the norm. Where nothing reads it, a systemd user unit starts AcroClip with the graphical
 * session instead. When both run, the second launch hands off to the first and quits.
 */
export async function linuxStartup(
   enabled: boolean,
   configDirectory: string,
   executable: string,
   args: string[],
   autostart: LinuxAutostart = "xdg"
): Promise<void> {
   const directory = join(configDirectory, "autostart");
   const path = join(directory, "acroclip.desktop");
   const units = join(configDirectory, "systemd", "user");
   const unit = join(units, unitName);
   const wanted = join(units, "graphical-session.target.wants", unitName);
   if (!enabled) {
      await Promise.all([rm(path, { force: true }), rm(unit, { force: true }), rm(wanted, { force: true })]);
      return;
   }
   const command = desktopExec(executable, args);
   const service = autostart === "systemd" ? systemdExec(executable, args) : "";
   await mkdir(directory, { recursive: true });
   await writeFile(path, `[Desktop Entry]\nType=Application\nName=AcroClip\nExec=${command}\nTerminal=false\nX-GNOME-Autostart-enabled=true\n`);
   if (autostart !== "systemd") {
      await Promise.all([rm(unit, { force: true }), rm(wanted, { force: true })]);
      return;
   }
   await mkdir(join(units, "graphical-session.target.wants"), { recursive: true });
   // KillMode=process: AcroClip restarts itself after an update, and that new process must outlive
   // the one systemd started. A stop while capturing asks before exiting, which nobody answers at
   // logout, so systemd gives up after 15 seconds instead of its default 90.
   await writeFile(
      unit,
      `[Unit]\nDescription=AcroClip\nPartOf=graphical-session.target\nAfter=graphical-session.target\n\n[Service]\nType=exec\nExecStart=${service}\nKillMode=process\nTimeoutStopSec=15\n\n[Install]\nWantedBy=graphical-session.target\n`
   );
   await rm(wanted, { force: true });
   await symlink(join("..", unitName), wanted);
}
