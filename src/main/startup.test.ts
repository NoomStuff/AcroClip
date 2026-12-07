import { access, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { linuxDesktopIdentity, linuxDesktopName, linuxStartup, removeLinuxDesktopIdentity } from "./startup";

describe("Linux packaged portal identity", () => {
   it("creates a matching desktop entry and updates only entries it owns", async () => {
      const directory = await mkdtemp(join(tmpdir(), "acroclip-desktop-"));
      const file = join(directory, "applications", linuxDesktopName);
      const icon = join(directory, "source-icon.png");
      await writeFile(icon, "isolated app icon");
      linuxDesktopIdentity(directory, "/apps/My App%.AppImage", icon);
      const initial = await readFile(file, "utf8");
      expect(initial).toContain('"/apps/My App%%.AppImage"');
      expect(initial).toContain("StartupWMClass=dev.acroclip.app");
      expect(initial).toContain("Icon=dev.acroclip.app");
      expect(await readFile(join(directory, "icons", "hicolor", "256x256", "apps", "dev.acroclip.app.png"), "utf8")).toBe("isolated app icon");
      linuxDesktopIdentity(directory, "/apps/new.AppImage", icon);
      expect(await readFile(file, "utf8")).toContain('Exec="/apps/new.AppImage"');
      await writeFile(file, "[Desktop Entry]\nName=My custom launcher\n");
      linuxDesktopIdentity(directory, "/apps/third.AppImage", "/apps/icon.png");
      expect(await readFile(file, "utf8")).toBe("[Desktop Entry]\nName=My custom launcher\n");
   });
   it("removes only its own entry when a package provides the system one", async () => {
      const directory = await mkdtemp(join(tmpdir(), "acroclip-desktop-"));
      const file = join(directory, "applications", linuxDesktopName);
      const icon = join(directory, "icons", "hicolor", "256x256", "apps", "dev.acroclip.app.png");
      const source = join(directory, "source-icon.png");
      await writeFile(source, "isolated app icon");
      removeLinuxDesktopIdentity(directory);
      linuxDesktopIdentity(directory, "/apps/AcroClip.AppImage", source);
      removeLinuxDesktopIdentity(directory);
      await expect(access(file)).rejects.toThrow();
      await expect(access(icon)).rejects.toThrow();
      await mkdir(join(directory, "applications"), { recursive: true });
      await writeFile(file, "[Desktop Entry]\nName=My custom launcher\n");
      removeLinuxDesktopIdentity(directory);
      expect(await readFile(file, "utf8")).toBe("[Desktop Entry]\nName=My custom launcher\n");
   });
});

describe("Linux launcher configuration", () => {
   it("rejects autostart entry injection before writing", async () => {
      const directory = await mkdtemp(join(tmpdir(), "acroclip-autostart-"));
      await expect(linuxStartup(true, directory, "/apps/app", ["bad\nHidden=true"])).rejects.toThrow("app path");
      await linuxStartup(true, directory, "/apps/My App", ["--clip"]);
      expect(await readFile(join(directory, "autostart", "acroclip.desktop"), "utf8")).toContain('Exec="/apps/My App" "--clip"');
      await linuxStartup(false, directory, "/apps/My App", []);
      await expect(readFile(join(directory, "autostart", "acroclip.desktop"))).rejects.toThrow();
   });
});

describe("Linux login items without XDG autostart", () => {
   it("adds a unit the graphical session wants, and removes it with the setting", async () => {
      const directory = await mkdtemp(join(tmpdir(), "acroclip-autostart-"));
      const unit = join(directory, "systemd", "user", "acroclip.service");
      const wanted = join(directory, "systemd", "user", "graphical-session.target.wants", "acroclip.service");
      await linuxStartup(true, directory, "/apps/AcroClip.AppImage", ["--startup"], "systemd");
      expect(await readFile(unit, "utf8")).toContain('ExecStart="/apps/AcroClip.AppImage" "--startup"\nKillMode=process');
      expect(await readFile(wanted, "utf8")).toContain("WantedBy=graphical-session.target");
      expect(await readFile(join(directory, "autostart", "acroclip.desktop"), "utf8")).toContain("AcroClip.AppImage");
      // Run again, as every launch does, then move to a desktop that reads autostart entries.
      await linuxStartup(true, directory, "/apps/AcroClip.AppImage", ["--startup"], "systemd");
      await linuxStartup(true, directory, "/apps/AcroClip.AppImage", ["--startup"], "xdg");
      await expect(readFile(unit)).rejects.toThrow();
      await expect(readFile(wanted)).rejects.toThrow();
      await linuxStartup(true, directory, "/apps/AcroClip.AppImage", ["--startup"], "systemd");
      await linuxStartup(false, directory, "/apps/AcroClip.AppImage", []);
      await expect(readFile(unit)).rejects.toThrow();
      await expect(readFile(join(directory, "autostart", "acroclip.desktop"))).rejects.toThrow();
   });
});
