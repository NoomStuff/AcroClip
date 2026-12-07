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
