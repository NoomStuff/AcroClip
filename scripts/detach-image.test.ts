import { expect, it } from "vitest";
import { detachImage } from "./detach-image";

const busy = { status: 1, stderr: 'hdiutil: couldn\'t eject "disk2" - Resource busy' };
const detach = (results: { status: number; stderr: string }[]) => {
   const calls: string[][] = [];
   const act = () =>
      detachImage(
         "/mounted",
         (args) => {
            calls.push(args);
            return results[calls.length - 1] ?? busy;
         },
         () => undefined
      );
   return { act, calls };
};

it("tries again while the image is busy", () => {
   const { act, calls } = detach([busy, busy, { status: 0, stderr: "" }]);
   act();
   expect(calls).toEqual(Array(3).fill(["detach", "/mounted"]));
});

it("forces the last try and reports when that fails too", () => {
   const { act, calls } = detach([]);
   expect(act).toThrow("Resource busy");
   expect(calls).toHaveLength(5);
   expect(calls.at(-1)).toEqual(["detach", "/mounted", "-force"]);
});

it("stops at any other error", () => {
   const { act, calls } = detach([{ status: 1, stderr: "No such file or directory" }]);
   expect(act).toThrow("No such file");
   expect(calls).toHaveLength(1);
});
