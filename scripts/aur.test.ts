import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { linuxDesktopName } from "../src/main/startup";
import { aurPackageName, aurSourceFile, aurSourceUrl, pkgbuild, sha256File, srcinfo, writeAurPackage } from "./aur";
import { publishedDownloads } from "./release-downloads";

const release = { version: "1.2.3", sha256: "ab".repeat(32) };
const roots: string[] = [];
afterEach(async () => {
   await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** One PKGBUILD array, as bash would read it. Values here never contain quotes. */
function array(text: string, name: string): string[] {
   const match = new RegExp(`^${name}=\\(([^)]*)\\)`, "m").exec(text);
   if (!match) throw new Error(`No ${name} array`);
   return [...match[1]!.matchAll(/'([^']*)'|"([^"]*)"/g)].map((value) => value[1] ?? value[2]!);
}

function srcinfoValues(text: string, key: string): string[] {
   return [...text.matchAll(new RegExp(`^\\t${key} = (.*)$`, "gm"))].map((value) => value[1]!);
}

it("downloads the public x64 AppImage that the release publishes", () => {
   const asset = publishedDownloads(release.version).find((file) => file.source === `AcroClip-${release.version}-linux-x86_64.AppImage`)!;
   expect(aurSourceUrl(release.version)).toBe(`https://github.com/NoomStuff/AcroClip/releases/download/v1.2.3/${asset.name}`);
   const text = pkgbuild(release);
   // The PKGBUILD resolves the tag from pkgver, so a pkgrel bump keeps the same download.
   expect(text).toContain(`source=("\${_appimage}::https://github.com/NoomStuff/AcroClip/releases/download/v\${pkgver}/${asset.name}")`);
   expect(text).toContain("pkgver=1.2.3\npkgrel=1\n");
   expect(array(text, "sha256sums")).toEqual([release.sha256]);
   expect(srcinfoValues(srcinfo(release), "source")).toEqual([`${aurSourceFile("1.2.3")}::${aurSourceUrl("1.2.3")}`]);
});

it("describes the same package in PKGBUILD and .SRCINFO", () => {
   const text = pkgbuild({ ...release, pkgrel: 2 });
   const info = srcinfo({ ...release, pkgrel: 2 });
   expect(info.startsWith(`pkgbase = ${aurPackageName}\n`)).toBe(true);
   expect(info.endsWith(`\npkgname = ${aurPackageName}\n`)).toBe(true);
   expect(text).toContain(`pkgname=${aurPackageName}\n`);
   for (const key of ["license", "depends", "optdepends", "provides", "conflicts", "options", "arch"])
      expect(srcinfoValues(info, key), key).toEqual(array(text, key));
   expect(srcinfoValues(info, "pkgrel")).toEqual(["2"]);
   expect(srcinfoValues(info, "noextract")).toEqual([aurSourceFile("1.2.3")]);
   expect(srcinfoValues(info, "sha256sums")).toEqual([release.sha256]);
   expect(array(text, "options")).toEqual(["!strip", "!debug"]);
});

it("installs a desktop entry that matches the app's window and its own entry", () => {
   const text = pkgbuild(release);
   expect(text).toContain(`/usr/share/applications/${linuxDesktopName}"`);
   expect(text).toContain("StartupWMClass=dev.acroclip.app\n");
   expect(text).toContain("Icon=dev.acroclip.app\n");
   expect(text).toContain("ln -s /opt/acroclip/acroclip");
   // electron-updater must never replace files pacman owns.
   expect(text).toContain('rm "${root}/resources/app-update.yml"');
});

it("declares the host libraries the recorder must load from the system", () => {
   const depends = array(pkgbuild(release), "depends");
   for (const name of ["glibc", "libglvnd", "libpipewire", "libpulse", "libva", "mesa", "gtk3", "nss", "alsa-lib", "libnotify"])
      expect(depends).toContain(name);
   expect(new Set(depends).size).toBe(depends.length);
});

it("adds a maintainer line only when one is given", () => {
   expect(pkgbuild(release)).not.toContain("# Maintainer:");
   expect(pkgbuild({ ...release, maintainer: "Some One <some@example.org>" }).split("\n")[0]).toBe("# Maintainer: Some One <some@example.org>");
});

it("rejects input that would break or inject into the PKGBUILD", () => {
   for (const bad of [
      { ...release, version: "1.2.3-beta" },
      { ...release, version: "1.2.3'; rm -rf /; '" },
      { ...release, sha256: "AB".repeat(32) },
      { ...release, sha256: "ab" },
      { ...release, pkgrel: 0 },
      { ...release, pkgrel: 1.5 },
      { ...release, maintainer: "Some One <some@example.org>\npkgver=9" },
      { ...release, maintainer: "nobody" },
   ]) {
      expect(() => pkgbuild(bad)).toThrow();
      expect(() => srcinfo(bad)).toThrow();
   }
});

// makepkg refuses to run as root, and only Arch-based systems have it.
const makepkg = process.platform === "linux" && process.getuid?.() !== 0 && spawnSync("makepkg", ["--version"]).status === 0;
it.skipIf(!makepkg)("writes the .SRCINFO that makepkg prints for the PKGBUILD", async () => {
   const directory = await mkdtemp(path.join(tmpdir(), "acroclip-aur-"));
   roots.push(directory);
   const input = { ...release, pkgrel: 3, maintainer: "Some One <some@example.org>" };
   await writeAurPackage(directory, input);
   const printed = spawnSync("makepkg", ["--printsrcinfo"], { cwd: directory, encoding: "utf8" });
   expect(printed.status, printed.stderr).toBe(0);
   expect(printed.stdout).toBe(srcinfo(input));
});

it("writes both files and hashes the AppImage it is given", async () => {
   const directory = await mkdtemp(path.join(tmpdir(), "acroclip-aur-"));
   roots.push(directory);
   const image = path.join(directory, "AcroClip-linux-x64.AppImage");
   await writeFile(image, "appimage bytes");
   const sha256 = await sha256File(image);
   expect(sha256).toBe(createHash("sha256").update("appimage bytes").digest("hex"));
   const output = path.join(directory, "aur");
   await writeAurPackage(output, { version: "1.2.3", sha256 });
   expect(await readFile(path.join(output, "PKGBUILD"), "utf8")).toBe(pkgbuild({ version: "1.2.3", sha256 }));
   expect(await readFile(path.join(output, ".SRCINFO"), "utf8")).toBe(srcinfo({ version: "1.2.3", sha256 }));
});
