import { describe, expect, it } from "vitest";
import type { CaptureSource } from "../../shared/types";
import { lastSource, parseSourceMemory } from "./source-memory";

const screen = (number: number, x: number): CaptureSource => ({
   id: `screen:${number}:0`,
   name: `Screen ${number}`,
   kind: "screen",
   thumbnail: "",
   bounds: { x, y: 0, width: 1920, height: 1080 },
});
const app = (window: number, name: string): CaptureSource => ({
   id: `window:${window}:0`,
   name,
   kind: "app",
   thumbnail: "",
   applicationId: name,
});
const sources = [screen(1, 0), screen(2, 1920), app(10, "Celeste"), app(11, "Valorant")];
const choice = (sourceId: string, rest = {}) => ({ sourceId, sourceApplicationId: "", sourceScreen: "", ...rest });

describe("last used sources", () => {
   it("returns to the source each type had", () => {
      const memory = { screen: choice("screen:2:0"), app: choice("window:11:0"), auto: choice("screen:1:0") };
      expect(lastSource(memory, "screen", sources)?.name).toBe("Screen 2");
      expect(lastSource(memory, "app", sources)?.name).toBe("Valorant");
      expect(lastSource(memory, "auto", sources)?.name).toBe("Screen 1");
   });

   it("starts Auto on the screen used before and other types on their first source", () => {
      expect(lastSource({ screen: choice("screen:2:0") }, "auto", sources)?.name).toBe("Screen 2");
      expect(lastSource({ screen: choice("screen:2:0") }, "app", sources)?.name).toBe("Celeste");
   });

   it("finds an app's new window and a renumbered screen, and falls back when they're gone", () => {
      const memory = {
         screen: choice("screen:1:0", { sourceScreen: "1920,0,1920,1080" }),
         app: choice("window:99:0", { sourceApplicationId: "Valorant" }),
      };
      expect(lastSource(memory, "screen", sources)?.name).toBe("Screen 2");
      expect(lastSource(memory, "app", sources)?.name).toBe("Valorant");
      expect(lastSource(memory, "app", [app(10, "Celeste")])?.name).toBe("Celeste");
      expect(lastSource(memory, "app", [screen(1, 0)])).toBeUndefined();
   });

   it("drops anything stored that isn't a source choice", () => {
      expect(parseSourceMemory(null)).toEqual({});
      expect(parseSourceMemory('{"screen":4,"app":{"sourceId":"window:1:0"},"other":{"sourceId":"x"}}')).toEqual({ app: choice("window:1:0") });
   });
});
