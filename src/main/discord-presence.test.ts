import { describe, expect, it } from "vitest";
import { FrameReader } from "./discord-presence";

describe("FrameReader", () => {
   it("refuses a length no Discord frame has", () => {
      const header = Buffer.alloc(8);
      header.writeUInt32LE(1, 0);
      header.writeUInt32LE(0xffffffff, 4);
      expect(() => new FrameReader().push(header)).toThrow();
   });
});
