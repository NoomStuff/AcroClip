import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const styles = join(import.meta.dirname, "../src/renderer/src");
const endless = readdirSync(styles, { recursive: true, encoding: "utf8" })
   .filter((file) => file.endsWith(".css"))
   .flatMap((file) =>
      readFileSync(join(styles, file), "utf8")
         .split(/[;,]/)
         .filter((part) => /\binfinite\b/.test(part))
         .map((part) => `${file}: ${part.trim()}`)
   );

describe("animations that never end", () => {
   it("stop while nobody uses the window", () => {
      expect(endless.length).toBeGreaterThan(5);
      expect(endless.filter((part) => !part.includes("var(--endless)"))).toEqual([]);
   });
});
