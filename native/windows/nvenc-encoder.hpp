// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once

namespace acroclip::windows {
/**
 * H.264 on NVIDIA's encoder with the settings and output of OBS's own, but on libOBS' device, so frames need no handover and are encoded a few at a time.
 * It takes "target_quality" and "max_bitrate" and refuses to start where OBS's encoder should be used instead.
 * Needs frame batching to be installed. When encoding fails, stopped() runs once on the encoding thread and no more packets come.
 */
void registerBatchedNvenc(const char *id, void (*stopped)());
}
