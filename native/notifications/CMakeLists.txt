# Builds from native/ with the recorder, or alone: cmake -S native/notifications -B <build>
if(CMAKE_SOURCE_DIR STREQUAL CMAKE_CURRENT_SOURCE_DIR)
  cmake_minimum_required(VERSION 3.24)
  project(acroclip_notifier LANGUAGES C CXX)
  set(CMAKE_CXX_STANDARD 17)
  set(CMAKE_CXX_STANDARD_REQUIRED ON)
endif()

if(WIN32)
  add_executable(acroclip-notifier WIN32 windows.cpp)
  target_include_directories(acroclip-notifier PRIVATE ../vendor)
  target_compile_definitions(acroclip-notifier PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN UNICODE _UNICODE)
  target_link_libraries(acroclip-notifier PRIVATE gdiplus user32 gdi32 psapi ole32 crypt32 winmm shell32 shlwapi shcore uuid)

  acroclip_brand_windows_target(acroclip-notifier "AcroClip feedback")
else()
  # Protocol XML is vendored so every build host generates the same code:
  # wlr-layer-shell-unstable-v1 from wlr-protocols 2b8d4332, the others from wayland-protocols 1.50.
  # The layer-shell code references xdg_popup, so xdg-shell is compiled in too.
  find_package(PkgConfig REQUIRED)
  find_program(WAYLAND_SCANNER wayland-scanner REQUIRED)
  pkg_check_modules(NOTIFIER REQUIRED IMPORTED_TARGET wayland-client xkbcommon cairo pangocairo gio-2.0 gio-unix-2.0 x11 xext xrandr)
  set(ACROCLIP_PROTOCOL_DIR "${CMAKE_CURRENT_BINARY_DIR}/protocols")
  file(MAKE_DIRECTORY "${ACROCLIP_PROTOCOL_DIR}")
  set(ACROCLIP_PROTOCOL_SOURCES)
  foreach(protocol wlr-layer-shell-unstable-v1 xdg-shell viewporter fractional-scale-v1)
    set(xml "${CMAKE_CURRENT_SOURCE_DIR}/protocols/${protocol}.xml")
    set(header "${ACROCLIP_PROTOCOL_DIR}/${protocol}-client-protocol.h")
    set(code "${ACROCLIP_PROTOCOL_DIR}/${protocol}-protocol.c")
    add_custom_command(
      OUTPUT "${header}" "${code}"
      COMMAND "${WAYLAND_SCANNER}" client-header "${xml}" "${header}"
      COMMAND "${WAYLAND_SCANNER}" private-code "${xml}" "${code}"
      DEPENDS "${xml}"
      VERBATIM)
    list(APPEND ACROCLIP_PROTOCOL_SOURCES "${header}" "${code}")
  endforeach()
  add_executable(acroclip-notifier linux.cpp shortcuts.cpp function-keys.cpp ${ACROCLIP_PROTOCOL_SOURCES})
  target_include_directories(acroclip-notifier PRIVATE ../vendor "${ACROCLIP_PROTOCOL_DIR}")
  target_compile_options(acroclip-notifier PRIVATE -Wall -Wextra)
  target_link_libraries(acroclip-notifier PRIVATE PkgConfig::NOTIFIER)
  # Cairo, Pango, GLib and the X11 client libraries load from the recorder's bundled lib folder.
  # DT_RPATH, unlike DT_RUNPATH, also covers their own dependencies, so the helper needs no
  # LD_LIBRARY_PATH from the app.
  set_target_properties(acroclip-notifier PROPERTIES BUILD_RPATH "$ORIGIN/lib" INSTALL_RPATH "$ORIGIN/lib")
  target_link_options(acroclip-notifier PRIVATE "LINKER:--disable-new-dtags")
endif()
