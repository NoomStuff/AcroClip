import { describe, expect, it } from "vitest";
import { classifyLibraries, libraryClass } from "./linux-library-policy";

describe("Linux recorder library policy", () => {
   it("never ships glibc, the GL vendor stack or NVIDIA userspace", () => {
      for (const soname of [
         "libc.so.6",
         "libm.so.6",
         "libresolv.so.2",
         "libnss_files.so.2",
         "ld-linux-x86-64.so.2",
         "libEGL.so.1",
         "libGLdispatch.so.0",
         "libcuda.so.1",
         "libnvidia-encode.so.1",
      ])
         expect(libraryClass(soname), soname).toBe("system");
   });

   it("prefers the host for libraries that load host plugins, drivers or config", () => {
      for (const soname of [
         "libpipewire-0.3.so.0",
         "libva.so.2",
         "libva-drm.so.2",
         "libvdpau.so.1",
         "libgbm.so.1",
         "libdrm.so.2",
         "libvulkan.so.1",
         "libOpenCL.so.1",
         "libasound.so.2",
         "libjack.so.0",
         "libpulse.so.0",
         "libwayland-client.so.0",
         "libxcb-dri3.so.0",
         "libxcb-damage.so.0",
         "libgio-2.0.so.0",
         "libstdc++.so.6",
         "libgcc_s.so.1",
         "libzstd.so.1",
      ])
         expect(libraryClass(soname), soname).toBe("host");
   });

   it("ships OBS, FFmpeg and codecs as the recorder's own", () => {
      for (const soname of ["libobs.so.30", "libavcodec.so.60", "libx264.so.164", "libSvtAv1Enc.so.1", "libpulsecommon-16.1.so"])
         expect(libraryClass(soname), soname).toBe("bundled");
   });

   it("gives a host library its dependencies from the host too, except package-private ones", () => {
      const classes = classifyLibraries(
         new Map([
            ["libpulse.so.0", ["libsndfile.so.1", "libpulsecommon-16.1.so", "libc.so.6"]],
            ["libsndfile.so.1", ["libFLAC.so.12"]],
            ["libFLAC.so.12", []],
            ["libopus.so.0", []],
            ["libpulsecommon-16.1.so", []],
            ["libavcodec.so.60", ["libsndfile.so.1", "libdav1d.so.7", "libopus.so.0"]],
            ["libdav1d.so.7", []],
         ])
      );
      expect(Object.fromEntries(classes)).toEqual({
         "libpulse.so.0": "host",
         "libsndfile.so.1": "host",
         "libFLAC.so.12": "host",
         "libpulsecommon-16.1.so": "bundled",
         "libavcodec.so.60": "bundled",
         "libdav1d.so.7": "bundled",
         "libopus.so.0": "bundled",
      });
   });
});
