import { expect, it, vi } from "vitest";

vi.mock("electron", () => ({ clipboard: { write: vi.fn() }, ClipboardItem: class {} }));
const { clipboardCommand } = await import("./clipboard-file");

const awkward = "C:\\Clips\\It's $(Get-Date) `x`; rm -r.mp4";

it("passes Windows paths with shell metacharacters as data rather than script", () => {
   for (const helper of [undefined, "acroclip-notifier.exe"]) {
      const command = clipboardCommand([awkward, "C:\\Clips\\Second.mp4"], "win32", { SystemRoot: "C:\\Windows" }, helper);
      expect(command?.file).toMatch(helper ?? /WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/);
      expect(command?.args.join(" ")).not.toContain("Get-Date");
      expect(command?.input).toBe(`${awkward}\nC:\\Clips\\Second.mp4\n`);
   }
});

it("passes every macOS path as its own argument", () => {
   const paths = ["/Clips/It's one.mp4", "/Clips/Two.mp4"];
   expect(clipboardCommand(paths, "darwin", {})?.args.slice(-2)).toEqual(paths);
   expect(clipboardCommand(paths.slice(0, 1), "darwin", {})?.args.at(-1)).toBe(paths[0]);
});
