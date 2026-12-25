const systemMessages: [RegExp, string][] = [
   [/\b(ENOSPC|EDQUOT)\b|No space left on device|Disk quota exceeded/, "The drive is full. Free up some space, then try again."],
   [/\bEROFS\b|Read-only file system/, "The drive is read-only, so nothing on it can change."],
];

/** For people: what went wrong, or what to do when that is unknown. */
export function errorMessage(error: unknown): string {
   const text = message(error);
   return systemMessages.find(([pattern]) => pattern.test(text))?.[1] ?? text;
}
function message(error: unknown): string {
   return typeof error === "string"
      ? error
      : error && typeof error === "object" && "message" in error && typeof error.message === "string"
        ? error.message
        : "Couldn't finish that. If it keeps happening, export logs from Settings.";
}

/** For logs. */
export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
