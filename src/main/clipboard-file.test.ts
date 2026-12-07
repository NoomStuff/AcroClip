import { expect, it, vi } from "vitest";

vi.mock("electron", () => ({ clipboard: { write: vi.fn() }, ClipboardItem: class {} }));
const { clipboardCommand } = await import("./clipboard-file");

it("passes a Windows path with shell metacharacters as data rather than script", () => {
   const awkward = "C:\\Clips\\It's $(Get-Date) `x`; rm -r.mp4";
   const command = clipboardCommand(awkward, "win32", { SystemRoot: "C:\\Windows" });
   expect(command?.file).toMatch(/WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/);
   expect(command?.args.join(" ")).not.toContain("Get-Date");
   expect(command?.env["ACROCLIP_CLIPBOARD_FILE"]).toBe(awkward);
});
