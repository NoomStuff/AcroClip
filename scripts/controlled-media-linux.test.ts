import { describe, expect, it } from "vitest";
import { linuxSystemRequirements } from "./controlled-media-linux";

describe("Linux media runtime baseline", () => {
   it("rejects a codec or compression library that was accidentally dynamically linked", () => {
      for (const library of ["libx264.so.164", "libdav1d.so.7", "libz.so.1"])
         expect(() => linuxSystemRequirements(`0x1 (NEEDED) Shared library: [${library}]`, "")).toThrow("Unexpected shared media dependency");
   });
});
