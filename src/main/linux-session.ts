// Match native/wayland/platform.cpp: the recorder owns capture, so Electron must not open a portal picker.
export function isWaylandSession(environment: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
   return platform === "linux" && (Boolean(environment["WAYLAND_DISPLAY"]) || environment["XDG_SESSION_TYPE"] === "wayland");
}
