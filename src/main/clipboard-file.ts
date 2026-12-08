import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { clipboard, ClipboardItem } from "electron";

interface ClipboardCommand {
   file: string;
   args: string[];
   env: NodeJS.ProcessEnv;
   /** Only a helper that prints "copied" proves it ran; older helpers ignore the request. */
   confirms?: boolean;
}

export function clipboardCommand(path: string, platform: NodeJS.Platform, environment: NodeJS.ProcessEnv, helper?: string): ClipboardCommand | null {
   if (platform === "win32" && helper) return { file: helper, args: ["--copy-file"], env: { ...environment, ACROCLIP_CLIPBOARD_FILE: path }, confirms: true };
   if (platform === "win32")
      return {
         // Use the inbox Windows PowerShell 5.1: PowerShell 7 dropped Set-Clipboard -LiteralPath.
         file: join(environment["SystemRoot"] ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
         args: ["-NoProfile", "-NonInteractive", "-Command", "Set-Clipboard -LiteralPath $env:ACROCLIP_CLIPBOARD_FILE"],
         env: { ...environment, ACROCLIP_CLIPBOARD_FILE: path },
      };
   if (platform === "darwin")
      return {
         file: "osascript",
         args: ["-e", "on run argv", "-e", "set the clipboard to (POSIX file (item 1 of argv))", "-e", "end run", path],
         env: environment,
      };
   return null;
}

export async function copyFileToClipboard(path: string, helper?: string): Promise<void> {
   if (helper && process.platform === "win32" && existsSync(helper)) {
      try {
         await runClipboardCommand(clipboardCommand(path, process.platform, process.env, helper)!);
         return;
      } catch {}
   }
   const command = clipboardCommand(path, process.platform, process.env);
   if (!command) {
      // Browsers paste from text/uri-list, while GNOME's file manager reads its own format. One write publishes both.
      const uri = pathToFileURL(path).href;
      await clipboard.write([new ClipboardItem({ "text/uri-list": `${uri}\r\n`, "x-special/gnome-copied-files": `copy\n${uri}` })]);
      return;
   }
   await runClipboardCommand(command);
}

function runClipboardCommand(command: ClipboardCommand): Promise<void> {
   return new Promise<void>((resolve, reject) => {
      const child = spawn(command.file, command.args, { env: command.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      let stderr = "";
      let stdout = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (data: string) => (stdout = (stdout + data).slice(-200)));
      const timer = setTimeout(() => child.kill(), 10_000);
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (data: string) => (stderr = (stderr + data).slice(-2000)));
      child.once("error", (error) => {
         clearTimeout(timer);
         reject(new Error(`The file couldn't be copied: ${error.message}`));
      });
      child.once("close", (code) => {
         clearTimeout(timer);
         if (code === 0 && (!command.confirms || stdout.includes("copied"))) resolve();
         else reject(new Error(stderr.trim() ? `The file couldn't be copied: ${stderr.trim()}` : "The file couldn't be copied."));
      });
   });
}
