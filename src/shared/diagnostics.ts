const repositoryUrl = "https://github.com/NoomStuff/AcroClip";

export interface RendererError {
   kind: "error" | "rejection" | "react";
   message: string;
   stack?: string | undefined;
   source?: string | undefined;
}

export interface BugReportContext {
   version: string;
   archive?: string;
}

export function bugReportUrl(context: BugReportContext): string {
   const url = new URL(`${repositoryUrl}/issues/new`);
   url.searchParams.set("template", "bug-report.yml");
   url.searchParams.set("version", context.version);
   if (context.archive) url.searchParams.set("logs", `Attach ${context.archive} here (drag it into this box).`);
   return url.toString();
}

const windowsNames: Array<[number, string]> = [
   [22000, "Windows 11"],
   [10240, "Windows 10"],
];

export function describeSystem(input: { platform: string; release: string; arch: string; macVersion?: string; wayland?: boolean; desktop?: string }): string {
   if (input.platform === "win32") {
      const build = Number(input.release.split(".")[2] ?? 0);
      const name = windowsNames.find(([minimum]) => build >= minimum)?.[1] ?? "Windows";
      return `${name} (${input.release}) ${input.arch}`;
   }
   if (input.platform === "darwin") return `macOS ${input.macVersion || input.release} ${input.arch}`;
   if (input.platform === "linux") {
      const session = input.wayland ? " Wayland" : " X11";
      return `Linux ${input.release} ${input.arch}${session}${input.desktop ? ` (${input.desktop})` : ""}`;
   }
   return `${input.platform} ${input.release} ${input.arch}`;
}

export function logArchiveName(at: Date): string {
   const pad = (value: number) => String(value).padStart(2, "0");
   return `AcroClip-logs-${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}.zip`;
}
