import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DesktopEntries } from "./desktop-entries";

vi.mock("electron", () => ({
   nativeImage: {
      createFromBuffer: (data: Buffer) => ({
         isEmpty: () => !data.length,
         resize: () => ({ toDataURL: () => `data:image/png;base64,${data.toString("base64")}` }),
      }),
   },
}));
const roots: string[] = [];
afterEach(async () => {
   for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function fixture(files: Record<string, string>) {
   const root = await mkdtemp(join(tmpdir(), "acroclip-desktop-entries-"));
   roots.push(root);
   for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), content);
   }
   return { root, entries: new DesktopEntries(async () => undefined, [join(root, "user"), join(root, "system")]) };
}
const entry = (name: string, rest = "") => `[Desktop Entry]\nType=Application\nName=${name}\nName[nl]=Anders\n${rest}\n[Desktop Action x]\nName=Other\n`;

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
});
