// Built on Ubuntu 24.04 for any glibc >= 2.39 distro. Libraries that load host plugins, drivers or config come from the host, since Ubuntu's compiled-in paths do not exist there.
// "system" is never shipped. "host" libraries load from the host when it defines every needed symbol version, and ours is the fallback. "bundled" always loads from lib/.
export type LibraryClass = "system" | "host" | "bundled";

const system = [
   // glibc. Its parts share GLIBC_PRIVATE symbols and must come from one build.
   /^(?:ld-linux.*|libc|libm|libmvec|libpthread|libdl|librt|libresolv|libanl|libutil|libnsl|libnss_\w+|libBrokenLocale|libthread_db|libc_malloc_debug|libmemusage|libpcprofile)\.so(?:\.|$)/,
   /^lib(?:GL|EGL|GLX|GLESv1_CM|GLESv2|OpenGL|GLdispatch|glapi)\.so/,
   // NVIDIA userspace must match the loaded kernel module.
   /^lib(?:cuda|nvcuvid|nvidia-[\w-]+)\.so/,
];

const host = [
   /^lib(?:drm(?:_\w+)?|gbm|va(?:-drm|-x11|-wayland|-glx)?|vdpau|vulkan|OpenCL|vpl|pciaccess|xshmfence)\.so/,
   // Display protocols. Host EGL and Mesa link these, and only one copy can load.
   /^lib(?:wayland-[\w-]+|xkbcommon(?:-x11)?|X11(?:-xcb)?|Xau|Xdmcp|Xext|Xfixes|Xrender|Xrandr|Xi|Xcursor|Xss|Xv|Xinerama|Xxf86vm|Xcomposite|Xdamage|SM|ICE|xcb(?:-[\w-]+)?)\.so/,
   /^lib(?:pipewire-0\.3|pulse(?:-simple|-mainloop-glib)?|asound|jack)\.so/,
   /^lib(?:dbus-1|systemd|udev|usb-1\.0|glib-2\.0|gobject-2\.0|gio-2\.0|gmodule-2\.0|gthread-2\.0|gdk_pixbuf-2\.0|decor-0|fontconfig|freetype|harfbuzz|p11-kit)\.so/,
   // Compiler runtimes. Host drivers are built with the host compiler.
   /^lib(?:stdc\+\+|gcc_s|gomp|gfortran|quadmath|atomic)\.so/,
   // Base libraries that host drivers link without our knowledge.
   /^lib(?:z|zstd|expat|ffi|lzma|bz2|elf)\.so/,
];

export function libraryClass(soname: string): LibraryClass {
   if (system.some((pattern) => pattern.test(soname))) return "system";
   if (host.some((pattern) => pattern.test(soname))) return "host";
   return "bundled";
}

// A soname with its package version, like libpulsecommon-16.1.so, is private to that package, so the host's copy has a different name.
const packagePrivate = /-\d+(?:\.\d+)*\.so$/;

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
