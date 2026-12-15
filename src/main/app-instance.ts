import { app } from "electron";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { clipArgument } from "../shared/clip-lengths";
import { iconPath } from "./app-paths";
import type { LogLevel } from "./diagnostics";
import { errorMessage } from "./error-message";
import { isPackagedApp } from "./identity";
import { launcherPath } from "./splash";
import { linuxAutostart, linuxDesktopIdentity, linuxDevelopmentDesktopIdentity, linuxStartup, removeLinuxDesktopIdentity, xdgDirectory } from "./startup";

export const startupArgument = "--startup";

const instanceHandoff = { acroclip: "handoff" };
const instanceWait = { acroclip: "wait" };
const instanceOwner = () => join(app.getPath("userData"), "instance-owner");

export type InstanceRequest = "handoff" | "wait" | undefined;

export function instanceRequest(data: unknown): InstanceRequest {
   const request = data && typeof data === "object" && "acroclip" in data ? data.acroclip : undefined;
   return request === instanceHandoff.acroclip ? "handoff" : request === instanceWait.acroclip ? "wait" : undefined;
}

export function launchedAtLogin(): boolean {
   return process.argv.includes(startupArgument) || (process.platform === "darwin" && app.getLoginItemSettings().wasOpenedAtLogin);
}

// Development builds share the installed app's profile and lock. An installed app exits for them; any other running instance comes forward.
function waitsForInstalledApp(): boolean {
   if (isPackagedApp() || clipArgument(process.argv) || process.argv.includes(startupArgument)) return false;
   try {
      return readFileSync(instanceOwner(), "utf8") === "installed";
   } catch {
      return false;
   }
}

async function takeOverInstance(): Promise<boolean> {
   for (let attempt = 0; attempt < 40; attempt++) {
      await new Promise((done) => setTimeout(done, 500));
      if (app.requestSingleInstanceLock(instanceWait)) return true;
   }
   return false;
}

/** Starts the app once it holds the single-instance lock, or quits and leaves the running instance in charge. */
export function startSingleInstance(start: () => void): void {
   if (app.requestSingleInstanceLock(isPackagedApp() ? undefined : instanceHandoff)) start();
   else if (!waitsForInstalledApp()) app.quit();
   else
      void takeOverInstance().then((taken) => {
         if (taken) start();
         else app.quit();
      });
}

export function recordInstanceOwner(log: (message: string) => void): void {
   try {
      mkdirSync(app.getPath("userData"), { recursive: true });
      writeFileSync(instanceOwner(), isPackagedApp() ? "installed" : "development");
   } catch (error) {
      log(`instance: owner not recorded: ${errorMessage(error)}`);
   }
}

/** The portal only recognizes apps with a desktop entry, so it must exist before Chromium asks. Returns why it couldn't be written. */
export function registerDesktopIdentity(): string {
   try {
      const data = xdgDirectory(process.env["XDG_DATA_HOME"], join(app.getPath("home"), ".local", "share"));
      const appImage = process.env["APPIMAGE"];
      const systemData = (process.env["XDG_DATA_DIRS"] || "/usr/local/share:/usr/share").split(":").filter(isAbsolute);
      if (!isPackagedApp()) linuxDevelopmentDesktopIdentity([data, ...systemData], process.execPath, [app.getAppPath()], iconPath());
      else if (appImage) linuxDesktopIdentity(data, appImage, iconPath());
      else removeLinuxDesktopIdentity(data);
      return "";
   } catch (error) {
      return errorMessage(error);
   }
}

export async function applyLoginStartup(enabled: boolean, log: (message: string, level?: LogLevel) => void): Promise<void> {
   const executable = process.env["PORTABLE_EXECUTABLE_FILE"] ?? process.env["APPIMAGE"] ?? launcherPath();
   const args = [...(isPackagedApp() ? [] : [app.getAppPath()]), startupArgument];
   if (process.platform === "linux") {
      const systemctl = (...command: string[]) => spawnSync("systemctl", ["--user", ...command], { stdio: "ignore", timeout: 2000 }).status === 0;
      const autostart = linuxAutostart(process.env, (unit) => systemctl("is-active", "--quiet", unit));
      if (enabled && autostart === "none") log("startup: this session starts no login items, so AcroClip can't start with it", "warn");
      await linuxStartup(enabled, xdgDirectory(process.env["XDG_CONFIG_HOME"], join(app.getPath("home"), ".config")), executable, args, autostart);
      spawn("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" }).on("error", () => undefined);
   } else app.setLoginItemSettings({ openAtLogin: enabled, path: executable, args });
}
