// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
namespace acroclip::vaapi {
/** Whether a render node encodes H.264 at a fixed quality on its video engine alone, without the shader cores games draw with. */
bool lowPowerH264(const char *device);
}
