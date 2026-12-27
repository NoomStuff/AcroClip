export type SaveOutcome =
   | { kind: "saved"; previousFootage: boolean; secondsSinceCapture: number }
   | { kind: "extended"; seconds: number; added: number }
   | { kind: "kept-both" }
   | { kind: "kept-parts" }
   | { kind: "extended-previous-kept" };

interface SaveNotice {
   message: string;
   detail?: string;
}

function ago(seconds: number): string {
   return seconds < 90 ? `${Math.max(1, Math.round(seconds))} s` : `${Math.round(seconds / 60)} min`;
}

export function clipLength(seconds: number): string {
   const whole = Math.max(0, Math.round(seconds));
   return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

export function savingNotice(extendTo?: number, shorter?: number): string {
   if (extendTo !== undefined) return `Extending clip to ${clipLength(extendTo)}`;
   return shorter === undefined ? "Saving clip…" : `Saving ${clipLength(shorter)}…`;
}

export function saveOutcomeNotice(outcome: SaveOutcome): SaveNotice {
   switch (outcome.kind) {
      case "saved":
         return outcome.previousFootage
            ? { message: `Saved up to ${ago(outcome.secondsSinceCapture)} ago`, detail: "Nothing was captured after that." }
            : { message: "Clip saved" };
      case "extended":
         return { message: `Clip extended to ${clipLength(outcome.seconds)}`, detail: `Added ${clipLength(outcome.added)} to the previous clip` };
      case "kept-both":
         return { message: "Saved as a separate clip", detail: "The previous clip couldn't be extended, so both are in your library." };
      case "kept-parts":
         return { message: "Saved as separate clips", detail: "The window changed size partway through, and the parts couldn't be joined." };
      case "extended-previous-kept":
         return { message: "Clip extended", detail: "The shorter version couldn't go to the trash, so it's still in your library." };
   }
}
