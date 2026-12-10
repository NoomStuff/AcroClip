import { expect, it } from "vitest";
import { clipArgument } from "./clip-lengths";

it("reads an optional length from --clip", () => {
   expect(clipArgument(["acroclip"])).toBeNull();
   expect(clipArgument(["acroclip", "--clip"])).toEqual({});
   expect(clipArgument(["acroclip", "--clip=30"])).toEqual({ seconds: 30 });
   expect(clipArgument(["acroclip", "--clip=1:30"])).toEqual({ seconds: 90 });
   expect(clipArgument(["acroclip", "--clip=2"])).toEqual({});
   expect(clipArgument(["acroclip", "--clip=soon"])).toEqual({});
});
