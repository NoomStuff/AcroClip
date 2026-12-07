import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { aurSourceFile, aurSourceUrl, pkgbuild, sha256File, srcinfo, writeAurPackage } from "./aur";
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
