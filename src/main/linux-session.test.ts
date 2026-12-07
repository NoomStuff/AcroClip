import { expect, it } from "vitest";
import { isWaylandSession } from "./linux-session";

it("recognizes sessions advertised without a Wayland socket name", () => {
   expect(isWaylandSession({ XDG_SESSION_TYPE: "wayland" }, "linux")).toBe(true);
   expect(isWaylandSession({ WAYLAND_DISPLAY: "wayland-1", XDG_SESSION_TYPE: "x11" }, "linux")).toBe(true);
});
