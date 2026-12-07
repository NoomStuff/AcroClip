import { describe, expect, it } from "vitest";
import { macSystemRequirements } from "./controlled-media-macos";

describe("macOS controlled media imports", () => {
   it("rejects build-machine and relocatable codec libraries", () => {
      for (const file of ["/opt/homebrew/lib/libx264.dylib", "@rpath/libdav1d.dylib", "/usr/libevil/libz.dylib"])
         expect(() => macSystemRequirements(`ffmpeg:\n\t${file} (compatibility version 1.0.0)`)).toThrow("Unexpected shared media dependency");
      expect(() => macSystemRequirements("ffmpeg:\n")).toThrow("Missing Mach-O");
   });
});
