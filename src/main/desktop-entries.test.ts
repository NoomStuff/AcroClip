import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { dataDirectories, DesktopEntries } from "./desktop-entries";

vi.mock("electron", () => ({
   nativeImage: {
      createFromBuffer: (data: Buffer) => ({
         isEmpty: () => !data.length,
         resize: () => ({ toDataURL: () => `data:image/png;base64,${data.toString("base64")}` }),
      }),
   },
}));
const roots: string[] = [];
let drawn: (svg: string) => string | undefined = () => undefined;
afterEach(async () => {
   drawn = () => undefined;
   for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function fixture(files: Record<string, string>) {
   const root = await mkdtemp(join(tmpdir(), "acroclip-desktop-entries-"));
   roots.push(root);
   for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), content);
   }
   return { root, entries: new DesktopEntries(async (svg) => drawn(svg), [join(root, "user"), join(root, "system")]) };
}
const entry = (name: string, rest = "") => `[Desktop Entry]\nType=Application\nName=${name}\nName[nl]=Anders\n${rest}\n[Desktop Action x]\nName=Other\n`;
const png = (value: string) => `data:image/png;base64,${Buffer.from(value).toString("base64")}`;

describe.skipIf(process.platform === "win32")("desktop entries", () => {
   it("finds an app by its id, its window class, the end of a reverse-DNS id or its Steam game", async () => {
      const { entries } = await fixture({
         "system/applications/org.kde.konsole.desktop": entry("Konsole", "Icon=utilities-terminal"),
         "system/applications/kde/extra.desktop": entry("Extra"),
         "system/applications/code.desktop": entry("Visual Studio Code", "StartupWMClass=Code"),
         "user/applications/Balatro.desktop": entry("Balatro", "Exec=steam steam://rungameid/2379780\nIcon=steam_icon_2379780"),
      });
      const name = async (id: string) => (await entries.find(id))?.name;
      expect(await name("org.kde.konsole")).toBe("Konsole");
      expect(await name("konsole")).toBe("Konsole");
      expect(await name("kde-extra")).toBe("Extra");
      expect(await name("Code")).toBe("Visual Studio Code");
      expect(await name("steam_app_2379780")).toBe("Balatro");
      expect(await name("nothing")).toBeUndefined();
      expect(await name("")).toBeUndefined();
   });
   it("prefers the user's own entry and reads only the main group", async () => {
      const { entries } = await fixture({
         "user/applications/game.desktop": entry("Mine"),
         "system/applications/game.desktop": entry("Theirs"),
         "system/applications/broken.desktop": "Name=No group\n",
      });
      expect((await entries.find("game"))?.name).toBe("Mine");
      expect(await entries.find("broken")).toBeUndefined();
   });
   it("prefers a PNG icon, accepts a scalable one, and gives up on a missing one", async () => {
      const { root, entries } = await fixture({
         "system/applications/both.desktop": entry("Both", "Icon=both"),
         "system/icons/hicolor/scalable/apps/both.svg": "<svg/>",
         "system/icons/hicolor/48x48/apps/both.png": "png",
         "system/applications/vector.desktop": entry("Vector", "Icon=vector"),
         "system/icons/hicolor/scalable/apps/vector.svg": "<svg/>",
         "system/applications/none.desktop": entry("None", "Icon=none"),
         "system/icons/hicolor/64x64/apps/steam_icon_7.png": "steam",
      });
      await writeFile(join(root, "system/applications/path.desktop"), entry("Path", `Icon=${join(root, "system/icons/hicolor/48x48/apps/both.png")}`));
      expect(await entries.icon("both")).toBe(png("png"));
      expect(await entries.icon("vector")).toBe(`data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`);
      drawn = (value) => value.replace("svg+xml", "png");
      expect(await entries.icon("vector")).toBe(png("<svg/>"));
      expect(await entries.icon("path")).toBe(png("png"));
      expect(await entries.icon("none")).toBeUndefined();
      // A game started from Steam without a menu entry still has Steam's icon for it.
      expect(await entries.icon("steam_app_7")).toBe(png("steam"));
   });
   it("looks in the user's data first and keeps relative paths out", () => {
      expect(dataDirectories({ XDG_DATA_HOME: "/u", XDG_DATA_DIRS: "/a:relative:/b" }, "/home/x")).toEqual([
         "/u",
         "/home/x/.local/share/flatpak/exports/share",
         "/a",
         "/b",
         "/var/lib/flatpak/exports/share",
         "/var/lib/snapd/desktop",
      ]);
   });
});
