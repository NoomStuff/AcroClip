import { delimiter } from "node:path";
import { expect, it } from "vitest";
import { launchOptions } from "./launch-options";

it("integrates with the system and captures in a normal run", () => {
   expect(launchOptions({})).toMatchObject({
      captureRefusal: undefined,
      privateDesktop: true,
      systemIntegration: true,
      trackActivity: true,
      exportsInProfile: false,
   });
});

it("keeps tests away from the system and pins activity unless a test asks for it", () => {
   expect(launchOptions({ ACROCLIP_TEST: "1" })).toMatchObject({
      systemIntegration: false,
      trackActivity: false,
      exportsInProfile: true,
      privateDesktop: true,
   });
   expect(launchOptions({ ACROCLIP_TEST: "1", ACROCLIP_TEST_ACTIVITY: "1" }).trackActivity).toBe(true);
});

it("refuses capture on a shared test desktop, but only in a test run", () => {
   const shared = launchOptions({ ACROCLIP_TEST: "1", ACROCLIP_SHARED_DESKTOP: "1" });
   expect(shared.privateDesktop).toBe(false);
   expect(shared.captureRefusal).toMatch(/person at the computer/);
   expect(launchOptions({ ACROCLIP_SHARED_DESKTOP: "1" }).privateDesktop).toBe(true);
});

it("refuses capture on a real copy and lists the profiles it came from", () => {
   const copy = launchOptions({ ACROCLIP_REAL_COPY: "/copy", ACROCLIP_REAL_COPY_ORIGINALS: ["/a", "", "/b"].join(delimiter) });
   expect(copy.realCopy).toEqual({ profile: "/copy", originals: ["/a", "/b"] });
   expect(copy.captureRefusal).toMatch(/copy of your data/);
});
