import { expect, it } from "vitest";
import { libraryWorkers } from "./library-work";

it("keeps to one library worker while capturing or behind another app", () => {
   expect(libraryWorkers({ capturing: true, background: false, processors: 24 })).toBe(1);
   expect(libraryWorkers({ capturing: false, background: true, processors: 24 })).toBe(1);
});
