import { expect, it } from "vitest";
import { gameNames, medalClip } from "./medal-clips";

const games = () => gameNames(["Left 4 Dead 2", "Counter-Strike 2", "Tom Clancys Rainbow Six Siege", "Tom Clancy's Rainbow Six® Siege"]);

it.each([
   ["MedalTVLeft4Dead220250806174200.mp4", "Left 4 Dead 2", [2025, 7, 6, 17, 42, 0, 0]],
   ["MedalTVBattlefield204220250806174200123.mp4", "Battlefield 2042", [2025, 7, 6, 17, 42, 0, 123]],
   ["MedalTVTomClancysRainbowSixSiege20250806174200123.mp4", "Tom Clancy's Rainbow Six® Siege", [2025, 7, 6, 17, 42, 0, 123]],
   ["MedalTVPUBGBattlegrounds20250806174200123 (2).mp4", "PUBG Battlegrounds", [2025, 7, 6, 17, 42, 0, 123]],
   ["MedalTV20250806174200123.mp4", undefined, [2025, 7, 6, 17, 42, 0, 123]],
] as const)("reads the game and time from %s", (name, source, [year, month, ...rest]) => {
   expect(medalClip(name, games)).toEqual({ ...(source ? { source } : {}), createdAt: new Date(year, month, ...rest).getTime(), recorder: "Medal" });
});

it.each(["MedalTVRoblox20251306174200123.mp4", "MedalTVRoblox.mp4", "My MedalTVRoblox20250806174200123.mp4", "Roblox 2025-08-06 17-42-00.mp4"])(
   "leaves %s alone",
   (name) => expect(medalClip(name, games)).toBeUndefined()
);
