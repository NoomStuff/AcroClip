/**
 * Which libraries the Linux recorder ships, and which ones it borrows from the host.
 *
 * The recorder is built on Ubuntu 24.04 and runs on any glibc >= 2.39 distro. A library that
 * loads distro plugins, drivers or config, or that must match a host daemon or kernel driver,
 * cannot come from Ubuntu: its compiled-in paths and ABI follow Ubuntu, not the host. Ubuntu's
 * libpipewire, for example, looks for SPA plugins in /usr/lib/x86_64-linux-gnu/spa-0.2, which
 * does not exist on Arch, and crashes the recorder when a capture starts.
 *
 * - "system": never shipped. glibc and the GL vendor stack must match the host's loader and
 *   kernel driver, as in the AppImage project's excludelist.
 * - "host": the host's copy wins whenever it defines every symbol version our binaries need
 *   from it. Our copy ships in lib/fallback/<soname>/ and joins the search path only when the
 *   host lacks the library or has an older one. That makes libstdc++ and libgcc_s "newest wins".
 *   Host drivers and plugins load into the same process, so the libraries they link (C++
 *   runtime, compression, X11/Wayland protocol, GLib) come from the host too. Everything an
 *   Ubuntu copy of a "host" library links is "host" as well, so a host library never gets an
 *   older Ubuntu dependency.
 * - "bundled": OBS, FFmpeg and the codecs, which define the recorder's behaviour. These always
 *   load from lib/.
 */
export type LibraryClass = "system" | "host" | "bundled";

const system = [
   // glibc. Its parts share GLIBC_PRIVATE symbols and must come from one build.
   /^(?:ld-linux.*|libc|libm|libmvec|libpthread|libdl|librt|libresolv|libanl|libutil|libnsl|libnss_\w+|libBrokenLocale|libthread_db|libc_malloc_debug|libmemusage|libpcprofile)\.so(?:\.|$)/,
   // GLVND and vendor GL. EGL picks the driver for the session's GPU.
   /^lib(?:GL|EGL|GLX|GLESv1_CM|GLESv2|OpenGL|GLdispatch|glapi)\.so/,
   // NVIDIA userspace must match the loaded kernel module.
   /^lib(?:cuda|nvcuvid|nvidia-[\w-]+)\.so/,
];

const host = [
   // GPU drivers, their loaders and their ioctl wrappers.
   /^lib(?:drm(?:_\w+)?|gbm|va(?:-drm|-x11|-wayland|-glx)?|vdpau|vulkan|OpenCL|vpl|pciaccess|xshmfence)\.so/,
   // Display protocols. Host EGL and Mesa link these, and only one copy can load.
   /^lib(?:wayland-[\w-]+|xkbcommon(?:-x11)?|X11(?:-xcb)?|Xau|Xdmcp|Xext|Xfixes|Xrender|Xrandr|Xi|Xcursor|Xss|Xv|Xinerama|Xxf86vm|Xcomposite|Xdamage|SM|ICE|xcb(?:-[\w-]+)?)\.so/,
   // Audio daemons and their plugin loaders.
   /^lib(?:pipewire-0\.3|pulse(?:-simple|-mainloop-glib)?|asound|jack)\.so/,
   // System services, and libraries that read host config or load host modules.
   /^lib(?:dbus-1|systemd|udev|usb-1\.0|glib-2\.0|gobject-2\.0|gio-2\.0|gmodule-2\.0|gthread-2\.0|gdk_pixbuf-2\.0|decor-0|fontconfig|freetype|harfbuzz|p11-kit)\.so/,
   // Compiler runtimes. Host drivers are built with the host compiler.
   /^lib(?:stdc\+\+|gcc_s|gomp|gfortran|quadmath|atomic)\.so/,
   // Base libraries that host drivers link without our knowledge.
   /^lib(?:z|zstd|expat|ffi|lzma|bz2|elf)\.so/,
];

/** The policy for one soname. Ubuntu dependencies of "host" libraries are promoted separately. */
export function libraryClass(soname: string): LibraryClass {
   if (system.some((pattern) => pattern.test(soname))) return "system";
   if (host.some((pattern) => pattern.test(soname))) return "host";
   return "bundled";
}

// A soname that carries its package version, like libpulsecommon-16.1.so, is that package's
// private library. The host's own copy of its package brings a differently named one.
const packagePrivate = /-\d+(?:\.\d+)*\.so$/;

/**
 * Classifies a dependency closure. `dependencies` maps each soname to the sonames its Ubuntu
 * copy loads. A "bundled" library that a "host" library loads, directly or not, becomes "host".
 */
export function classifyLibraries(dependencies: ReadonlyMap<string, readonly string[]>): Map<string, LibraryClass> {
   const result = new Map<string, LibraryClass>();
   for (const soname of dependencies.keys()) result.set(soname, libraryClass(soname));
   const pending = [...result].filter(([, kind]) => kind === "host").map(([soname]) => soname);
   for (let soname = pending.pop(); soname !== undefined; soname = pending.pop())
      for (const dependency of dependencies.get(soname) ?? [])
         if (result.get(dependency) === "bundled" && !packagePrivate.test(dependency)) {
            result.set(dependency, "host");
            pending.push(dependency);
         }
   return result;
}
