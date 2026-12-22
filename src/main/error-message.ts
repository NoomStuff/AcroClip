/** For people: what went wrong, or what to do when that is unknown. */
export function errorMessage(error: unknown): string {
   return typeof error === "string"
      ? error
      : error && typeof error === "object" && "message" in error && typeof error.message === "string"
        ? error.message
        : "Couldn't finish that. If it keeps happening, export logs from Settings.";
}

/** For logs. */
export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
