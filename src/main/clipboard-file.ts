import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { clipboard, ClipboardItem } from "electron";

interface ClipboardCommand {
   file: string;
   args: string[];
   /** Paths go in as data, one per line, so nothing in a name can be read as script. */
   input?: string;
   /** Only a helper that prints "copied" proves it ran; older helpers ignore the request. */
   confirms?: boolean;
}

export function clipboardCommand(
   paths: readonly string[],
   platform: NodeJS.Platform,
   environment: NodeJS.ProcessEnv,
   helper?: string
): ClipboardCommand | null {
   const input = `${paths.join("\n")}\n`;
   if (platform === "win32" && helper) return { file: helper, args: ["--copy-files"], input, confirms: true };
   if (platform === "win32")
      return {
         // Use the inbox Windows PowerShell 5.1: PowerShell 7 dropped Set-Clipboard -LiteralPath.
         file: join(environment["SystemRoot"] ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
         args: [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$in = New-Object IO.StreamReader([Console]::OpenStandardInput(), [Text.Encoding]::UTF8); Set-Clipboard -LiteralPath @($in.ReadToEnd().Split([char]10) | Where-Object { $_ }) -ErrorAction Stop",
         ],
         input,
      };
   if (platform === "darwin" && paths.length > 1)
      return {
         file: "osascript",
         args: [
            "-l",
            "JavaScript",
            "-e",
            'ObjC.import("AppKit"); function run(paths) { const board = $.NSPasteboard.generalPasteboard; board.clearContents; if (!board.writeObjects($(paths.map((path) => $.NSURL.fileURLWithPath(path))))) throw new Error("The clipboard refused the files."); }',
            ...paths,
         ],
      };
   if (platform === "darwin")
      return {
         file: "osascript",
         args: ["-e", "on run argv", "-e", "set the clipboard to (POSIX file (item 1 of argv))", "-e", "end run", ...paths],
      };
   return null;
}

export async function copyFilesToClipboard(paths: readonly string[], helper?: string): Promise<void> {
   if (helper && process.platform === "win32" && existsSync(helper)) {
      try {
         await runClipboardCommand(clipboardCommand(paths, process.platform, process.env, helper)!);
         return;
      } catch {}
   }
   const command = clipboardCommand(paths, process.platform, process.env);
   if (!command) {
      // Browsers paste from text/uri-list, while GNOME's file manager reads its own format. One write publishes both.
      const uris = paths.map((path) => pathToFileURL(path).href);
      await clipboard.write([
         new ClipboardItem({ "text/uri-list": uris.map((uri) => `${uri}\r\n`).join(""), "x-special/gnome-copied-files": ["copy", ...uris].join("\n") }),
      ]);
      return;
   }
   await runClipboardCommand(command);
}

function runClipboardCommand(command: ClipboardCommand): Promise<void> {
   return new Promise<void>((resolve, reject) => {
      const child = spawn(command.file, command.args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      // A helper that quits early closes its input. The exit code says why.
      child.stdin.on("error", () => undefined);
      child.stdin.end(command.input);
      let stderr = "";
      let stdout = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (data: string) => (stdout = (stdout + data).slice(-200)));
      const timer = setTimeout(() => child.kill(), 10_000);
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (data: string) => (stderr = (stderr + data).slice(-2000)));
      child.once("error", (error) => {
         clearTimeout(timer);
         reject(new Error(`Couldn't copy to the clipboard: ${error.message}`));
      });
      child.once("close", (code) => {
         clearTimeout(timer);
         if (code === 0 && (!command.confirms || stdout.includes("copied"))) resolve();
         else reject(new Error(stderr.trim() ? `Couldn't copy to the clipboard: ${stderr.trim()}` : "Couldn't copy to the clipboard."));
      });
   });
}
