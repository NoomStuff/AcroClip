import { describe, expect, it } from "vitest";
import { masterTracks, sourceTracks } from "../shared/source-tracks";
import { mixedSignals } from "./source-tracks";

const tone = (frequency: number, volume = 6000) => Int16Array.from({ length: 8000 }, (_, index) => volume * Math.sin((2 * Math.PI * frequency * index) / 8000));
const sum = (...signals: Int16Array[]) => Int16Array.from({ length: 8000 }, (_, index) => signals.reduce((total, signal) => total + signal[index]!, 0));
const [game, voice, music] = [tone(200), tone(900), tone(1500)];
const silent = new Int16Array(8000);

describe("which sources Master is a mix of", () => {
   it("finds every source, also one that stayed silent or barely made a sound", () => {
      expect(mixedSignals([sum(game, voice, music), game, voice, music])).toEqual([true, true, true]);
      expect(mixedSignals([game, game, silent])).toEqual([true, true]);
      expect(mixedSignals([sum(game, tone(900, 20)), game, tone(900, 20)])).toEqual([true, true]);
      expect(mixedSignals([silent, silent, silent])).toEqual([true, true]);
   });
   it("spots sources outside Master, and drops the later of two that repeat each other", () => {
      expect(mixedSignals([sum(game, music), game, voice, music])).toEqual([true, false, true]);
      expect(mixedSignals([sum(game, voice), game, voice, game])).toEqual([true, true, false]);
   });
   it("refuses a first track that isn't the sum of the others", () => {
      expect(mixedSignals([game, voice, music])).toBeUndefined();
      expect(mixedSignals([sum(game, voice, music), game, voice])).toBeUndefined();
      expect(mixedSignals([silent, game, voice])).toBeUndefined();
      expect(mixedSignals([new Int16Array(), new Int16Array()])).toBeUndefined();
   });
});

describe("the sources of a clip", () => {
   const track = (index: number, title: string, codec = "aac") => ({ index, title, codec });
   it("offers a choice only for a Master with its own sources", () => {
      expect(sourceTracks([track(1, "Master"), track(2, "Application"), track(3, "Microphone")]).map((source) => source.title)).toEqual([
         "Application",
         "Microphone",
      ]);
      expect(sourceTracks([track(1, "Master"), track(2, "Application")])).toHaveLength(1);
      expect(sourceTracks([track(1, "Master")])).toEqual([]);
      expect(sourceTracks([track(1, "Game"), track(2, "Microphone"), track(3, "Chat")])).toEqual([]);
      expect(sourceTracks([track(1, "Master", "opus"), track(2, "Game"), track(3, "Chat")])).toEqual([]);
      expect(sourceTracks([])).toEqual([]);
   });
   it("keeps a source out of the new Master when it wasn't in the old one, unless it's all that's left", () => {
      const sources = [
         { index: 2, title: "Application", inMaster: true },
         { index: 3, title: "Microphone", inMaster: true },
         { index: 4, title: "Speakers", inMaster: false },
      ];
      expect(masterTracks(sources, [3])).toEqual([2]);
      expect(masterTracks(sources, [2, 3])).toEqual([4]);
      expect(masterTracks(sources, [2, 3, 4])).toEqual([]);
   });
});
