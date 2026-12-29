import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isPackagedApp } from "./identity";

const here = dirname(fileURLToPath(import.meta.url));
const executableName = (name: string) => (process.platform === "win32" ? `${name}.exe` : name);

type HelperName = "acroclip-recorder" | "acroclip-notifier";

export function helperPath(name: HelperName): string {
   return isPackagedApp() ? join(process.resourcesPath, "recorder", executableName(name)) : resolve(here, "../../resources/recorder", executableName(name));
}

export function iconFile(file: string): string {
   return isPackagedApp() ? join(process.resourcesPath, "icons", file) : resolve(here, "../../build", file);
}

export function iconPath(): string {
   return iconFile(process.platform === "win32" ? "icon.ico" : "icon.png");
}

export function feedbackSound(file: string): string {
   return join(isPackagedApp() ? process.resourcesPath : resolve(here, "../../resources"), "feedback", file);
}

export const preloadScript = (): string => join(here, "../preload/index.cjs");
export const rendererPage = (): string => join(here, "../renderer/index.html");
export const overlayPage = (): string => join(here, "../renderer/overlay.html");
