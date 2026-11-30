import { createReadStream } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { nativeImage } from "electron";

/** An installed app as its desktop entry describes it. */
export interface DesktopEntry {
   name: string;
   icon: string;
}
/** Rereading every entry takes a few milliseconds, and apps are rarely installed while AcroClip runs. */
const INDEX_MS = 60_000;
/** Draws an SVG data URL as a PNG one, or gives nothing while no window is open to draw it. */
export type RasterizeIcon = (svg: string) => Promise<string | undefined>;
const ICON_LIMIT = 45_000;
const sizes = ["64x64", "48x48", "96x96", "128x128", "256x256", "512x512", "32x32"];
const themes = ["hicolor", "breeze", "Adwaita", "Papirus", "Yaru"];

export function dataDirectories(environment: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
   const system = (environment["XDG_DATA_DIRS"] || "/usr/local/share:/usr/share").split(":");
   return [
      ...new Set([
         environment["XDG_DATA_HOME"] || join(home, ".local/share"),
         join(home, ".local/share/flatpak/exports/share"),
         ...system,
         "/var/lib/flatpak/exports/share",
         "/var/lib/snapd/desktop",
      ]),
   ].filter((directory) => directory.startsWith("/"));
}

async function readEntry(file: string): Promise<{ entry: DesktopEntry; windowClass: string; steamId: string } | null> {
   const entry: DesktopEntry = { name: "", icon: "" };
   let windowClass = "",
      steamId = "",
      inside = false,
      lines = 0;
   const reader = createInterface({ input: createReadStream(file, { encoding: "utf8", end: 64 * 1024 }) });
   try {
      for await (const line of reader) {
         if (++lines > 400) break;
         if (line.startsWith("[")) {
            if (inside) break;
            inside = line.trim() === "[Desktop Entry]";
            continue;
         }
         if (!inside) continue;
         const split = line.indexOf("=");
         if (split < 0) continue;
         const key = line.slice(0, split).trim(),
            value = line.slice(split + 1).trim();
         if (key === "Name") entry.name = value;
         else if (key === "Icon") entry.icon = value;
         else if (key === "StartupWMClass") windowClass = value;
         else if (key === "Exec") steamId = /steam:\/\/rungameid\/(\d+)/.exec(value)?.[1] ?? "";
      }
   } catch {
      return null;
   } finally {
      reader.close();
   }
   return entry.name ? { entry, windowClass, steamId } : null;
}

/** Finds names and icons for windows by the application id or class the desktop reports. */
export class DesktopEntries {
   private index: { at: number; entries: Promise<Map<string, DesktopEntry>> } | null = null;
   private readonly icons = new Map<string, Promise<string | undefined>>();
   private readonly directories: string[];
   private readonly rasterize: RasterizeIcon;
   constructor(rasterize: RasterizeIcon, directories = dataDirectories()) {
      this.rasterize = rasterize;
      this.directories = directories;
   }
   async find(desktopId: string): Promise<DesktopEntry | undefined> {
      if (!desktopId) return undefined;
      const entries = await this.load();
      const id = desktopId.toLowerCase();
      // Some apps report only the last part of a reverse-DNS id, and some the whole id where the entry has the short one.
      return entries.get(id) ?? entries.get(id.split(".").at(-1)!);
   }
   /** A data URL, or undefined when no icon file can be shown. */
   icon(desktopId: string): Promise<string | undefined> {
      let icon = this.icons.get(desktopId);
      if (!icon) {
         icon = this.find(desktopId).then(async (entry) => {
            const steam = /^steam_app_(\d+)$/.exec(desktopId)?.[1];
            const name = entry?.icon || (steam ? `steam_icon_${steam}` : desktopId);
            const found = await this.loadIcon(name);
            // Drawn again later, once there's a window to draw it.
            if (found?.startsWith("data:image/svg")) this.icons.delete(desktopId);
            return found;
         });
         this.icons.set(desktopId, icon);
         while (this.icons.size > 256) this.icons.delete(this.icons.keys().next().value!);
      }
      return icon;
   }
   private load(): Promise<Map<string, DesktopEntry>> {
      if (this.index && Date.now() - this.index.at < INDEX_MS) return this.index.entries;
      const entries = this.read();
      this.index = { at: Date.now(), entries };
      return entries;
   }
   private async read(): Promise<Map<string, DesktopEntry>> {
      const ids = new Map<string, DesktopEntry>(),
         classes = new Map<string, DesktopEntry>(),
         short = new Map<string, DesktopEntry>();
      for (const directory of this.directories) {
         const folder = join(directory, "applications");
         const files = (await readdir(folder, { recursive: true }).catch(() => [])).filter((file) => file.endsWith(".desktop")).slice(0, 5000);
         // A few at a time, so a large menu never opens thousands of files at once.
         for (let start = 0; start < files.length; start += 32)
            await Promise.all(
               files.slice(start, start + 32).map(async (file) => {
                  const found = await readEntry(join(folder, file));
                  if (!found) return;
                  // Earlier directories override later ones, and an entry in a subfolder joins its path with dashes.
                  const id = file.replaceAll("/", "-").slice(0, -".desktop".length).toLowerCase();
                  if (!ids.has(id)) ids.set(id, found.entry);
                  const windowClass = found.windowClass.toLowerCase();
                  if (windowClass && !classes.has(windowClass)) classes.set(windowClass, found.entry);
                  if (found.steamId && !classes.has(`steam_app_${found.steamId}`)) classes.set(`steam_app_${found.steamId}`, found.entry);
                  const last = id.split(".").at(-1)!;
                  if (!short.has(last)) short.set(last, found.entry);
               })
            );
      }
      return new Map([...short, ...classes, ...ids]);
   }
   private async loadIcon(name: string): Promise<string | undefined> {
      if (!name) return undefined;
      const candidates = name.startsWith("/") ? [name] : this.iconFiles(basename(name));
      for (const file of candidates) {
         const size = await stat(file).then(
            (info) => (info.isFile() ? info.size : 0),
            () => 0
         );
         if (!size || size > 4 * 1024 * 1024) continue;
         const value = await this.readIcon(file).catch(() => undefined);
         if (value) return value;
      }
      return undefined;
   }
   private async readIcon(file: string): Promise<string | undefined> {
      if (file.endsWith(".svg")) {
         const value = `data:image/svg+xml;base64,${(await readFile(file)).toString("base64")}`;
         return (await this.rasterize(value)) ?? (value.length <= ICON_LIMIT ? value : undefined);
      }
      const image = nativeImage.createFromBuffer(await readFile(file));
      if (image.isEmpty()) return undefined;
      const value = image.resize({ width: 32, height: 32, quality: "best" }).toDataURL();
      return value.length <= ICON_LIMIT ? value : undefined;
   }
   /** PNGs first. The library stores an app's icon with its clips as a PNG, and games ship one. */
   private *iconFiles(name: string): Generator<string> {
      for (const directory of this.directories) {
         for (const size of sizes) yield join(directory, "icons/hicolor", size, "apps", `${name}.png`);
         yield join(directory, "pixmaps", `${name}.png`);
      }
      for (const directory of this.directories) {
         for (const theme of themes) {
            yield join(directory, "icons", theme, "scalable/apps", `${name}.svg`);
            yield join(directory, "icons", theme, "apps/48", `${name}.svg`);
            yield join(directory, "icons", theme, "48x48/apps", `${name}.svg`);
            if (theme !== "hicolor") yield join(directory, "icons", theme, "48x48/apps", `${name}.png`);
         }
         yield join(directory, "pixmaps", `${name}.svg`);
      }
   }
}
