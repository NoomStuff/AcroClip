import { describe, expect, it } from "vitest";
import { FrameReader, GAME_HOLD_MS, GAME_RETURN_MS, PresenceSession } from "./discord-presence";

describe("FrameReader", () => {
   it("refuses a length no Discord frame has", () => {
      const header = Buffer.alloc(8);
      header.writeUInt32LE(1, 0);
      header.writeUInt32LE(0xffffffff, 4);
      expect(() => new FrameReader().push(header)).toThrow();
   });
});

describe("PresenceSession", () => {
   const deadlock = { name: "Deadlock" };
   const hour = 60 * 60_000;

   it("counts time from when each game started, not from when capture did", () => {
      const session = new PresenceSession();
      expect(session.update("recording", undefined, 0).startedAt).toBe(0);
      expect(session.update("recording", deadlock, 9 * hour)).toMatchObject({ game: deadlock, startedAt: 9 * hour });
      expect(session.update("recording", deadlock, 9 * hour + 60_000).startedAt).toBe(9 * hour);
      expect(session.update("recording", { name: "Hades" }, 10 * hour).startedAt).toBe(10 * hour);
   });

   it("keeps a game's time through an alt-tab, a pause and a capture restart", () => {
      const session = new PresenceSession();
      session.update("recording", deadlock, 1000);
      session.update("recording", { name: "Helium" }, 2000);
      expect(session.update("recording", deadlock, 60_000).startedAt).toBe(1000);
      expect(session.update("waiting", undefined, 90_000)).toMatchObject({ paused: true, startedAt: 1000 });
      session.update("stopped", undefined, 100_000);
      expect(session.update("recording", deadlock, 110_000).startedAt).toBe(1000);
   });

   it("starts over when a game returns after a long break", () => {
      const session = new PresenceSession();
      session.update("recording", deadlock, 0);
      session.update("waiting", undefined, 1000);
      expect(session.update("recording", deadlock, GAME_RETURN_MS).startedAt).toBe(GAME_RETURN_MS);
   });

   it("goes back to the capture's time and keeps its clips once no game is left", () => {
      const session = new PresenceSession();
      session.update("recording", undefined, 0);
      session.update("recording", deadlock, 5000);
      session.countClip();
      session.update("recording", undefined, 6000);
      expect(session.update("recording", undefined, 6000 + GAME_HOLD_MS)).toMatchObject({ game: undefined, startedAt: 0, clips: 1 });
   });
});
