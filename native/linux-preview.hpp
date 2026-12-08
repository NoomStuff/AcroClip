#pragma once
#include <obs.h>

namespace acroclip::preview {
// show() and hide() run only on the command thread. A slow reader drops frames rather than stalling the graphics thread.
bool initialize();
void show(obs_source_t *source = nullptr);
void hide();
}
