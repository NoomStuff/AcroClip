# OBS Studio NVIDIA audio effects

Unmodified `nvidia-audiofx-filter.c`, `nvafx-load.h` and `nv_sdk_versions.h` from OBS Studio 32.2.2 (`plugins/nv-filters`, commit ba2f32bdf791005443988a4955e963663e16b1ed), GPL-2.0-or-later. Source: https://github.com/obsproject/obs-studio/tree/32.2.2/plugins/nv-filters

Windows only. The filter loads NVIDIA's Audio Effects redistributable from where NVIDIA installs it, and `native/audio-filters.cpp` only loads it once a noise suppression filter uses the NVIDIA engine.
