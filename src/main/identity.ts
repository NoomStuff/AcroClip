import { app } from "electron";
import { spawn } from "node:child_process";

// A branded exe loads default_app in dev and its filename alone sets isPackaged=true, so keep the real launch mode.
export function isPackagedApp(): boolean {
   return app.isPackaged && !process.defaultApp;
}

export function windowsAppId(): string {
   // Explorer groups every window under an installed shortcut's icon, so dev must not join that group or overwrite its identity.
   return isPackagedApp() ? "dev.acroclip.app" : "dev.acroclip.app.development";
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
