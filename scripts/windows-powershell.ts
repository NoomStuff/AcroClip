import path from "node:path";

// A bare `powershell` on the 20261116 runner image printed nothing and exited 0.
export const windowsPowerShell = path.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
