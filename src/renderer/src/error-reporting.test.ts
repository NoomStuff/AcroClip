import { describe, expect, it } from "vitest";
import { createErrorReporter } from "./error-reporting";
import type { RendererError } from "../../shared/diagnostics";

describe("createErrorReporter", () => {
   it("skips repeats of the same error for a while", () => {
      const sent: RendererError[] = [];
      let now = 0;
      const report = createErrorReporter(
         async (error) => void sent.push(error),
         () => now
      );
      report("error", new Error("boom"), "Viewer.tsx:10");
      report("error", new Error("boom"));
      now = 11_000;
      report("error", new Error("boom"));
      report("rejection", "plain string");
      expect(sent.map((error) => [error.kind, error.message])).toEqual([
         ["error", "boom"],
         ["error", "boom"],
         ["rejection", "plain string"],
      ]);
      expect(sent[0]).toMatchObject({ source: "Viewer.tsx:10", stack: expect.stringContaining("boom") });
   });
});
