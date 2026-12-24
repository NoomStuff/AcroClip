import { delimiter } from "node:path";

interface LaunchOptions {
   /** A profile folder that replaces the real one. */
   profile: string | undefined;
   /** The collection used until setup picks one. */
   defaultCollection: string | undefined;
   /** A copy of someone's real data, with the profiles it was copied from, newest first. */
   realCopy: { profile: string; originals: string[] } | undefined;
   /** Why capture can't start in this run. */
   captureRefusal: string | undefined;
   /** Off when a test shares the desktop of the person at the computer, so it neither plays sounds nor looks at their screen. */
   privateDesktop: boolean;
   /** Off in tests: login items, the Linux desktop entry, desktop portal shortcuts, Discord, relaunching, capture on launch, catalog downloads. */
   systemIntegration: boolean;
   /** Tests pin the window's activity unless they test it. */
   trackActivity: boolean;
   /** Pretends the collection's drive is almost full, and watches it without recording. */
   lowSpace: boolean;
   /** Tests export logs into the profile instead of the downloads folder. */
   exportsInProfile: boolean;
}

export function launchOptions(env: Readonly<Record<string, string | undefined>>): LaunchOptions {
   const test = env["ACROCLIP_TEST"] === "1";
   const sharedDesktop = test && env["ACROCLIP_SHARED_DESKTOP"] === "1";
   const realCopy = env["ACROCLIP_REAL_COPY"] || undefined;
   return {
      profile: env["ACROCLIP_PROFILE"] || undefined,
      defaultCollection: env["ACROCLIP_COLLECTION"] || undefined,
      realCopy: realCopy ? { profile: realCopy, originals: (env["ACROCLIP_REAL_COPY_ORIGINALS"] ?? "").split(delimiter).filter(Boolean) } : undefined,
      captureRefusal: sharedDesktop
         ? "Capture is off in this test run, because it would record the screen of the person at the computer."
         : realCopy
           ? "Capture is off on a copy of your data, so clips can't land in the real collection."
           : undefined,
      privateDesktop: !sharedDesktop,
      systemIntegration: !test,
      trackActivity: !test || env["ACROCLIP_TEST_ACTIVITY"] === "1",
      lowSpace: env["ACROCLIP_LOW_SPACE"] === "1",
      exportsInProfile: test,
   };
}
