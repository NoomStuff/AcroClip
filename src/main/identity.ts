import { app } from "electron";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

// A branded exe loads default_app in dev and its filename alone sets isPackaged=true, so keep the real launch mode.
export function isPackagedApp(): boolean {
   return app.isPackaged && !process.defaultApp;
}

export function windowsAppId(): string {
   if (isPackagedApp()) return "dev.acroclip.app";
   // Dev keeps out of the installed app's taskbar group. Explorer caches an identity's icon for good, so each dev
   // executable gets its own identity and a replaced runtime can't leave a blank icon behind.
   return `dev.acroclip.app.development.${createHash("sha256").update(process.execPath.toLowerCase()).digest("hex").slice(0, 8)}`;
}

export function registerWindowsIdentity(icon: string): void {
   if (process.platform !== "win32" || process.env["ACROCLIP_TEST"] === "1") return;
   const write = (key: string, name: string, value: string) =>
      spawn("reg", ["add", key, "/v", name, "/t", "REG_SZ", "/d", value, "/f"], { windowsHide: true, stdio: "ignore" }).on("error", () => undefined);
   const key = `HKCU\\Software\\Classes\\AppUserModelId\\${windowsAppId()}`;
   write(key, "DisplayName", "AcroClip");
   write(key, "IconUri", icon);
   write("HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\Shell\\MuiCache", `${process.execPath}.FriendlyAppName`, "AcroClip");
}
