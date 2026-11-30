#pragma once
#include <obs.h>

namespace acroclip::preview {
/**
 * A small copy of what the recorder captures, for the app's Capture page.
 *
 * libOBS renders the recording canvas once per frame for the encoder. While
 * the preview is shown, a callback on libOBS's graphics thread draws that
 * finished texture into a 640x360 (or smaller, same aspect) texture about 15
 * times a second, stages it, and reads it back two frames later so it never
 * waits for the GPU. A writer thread sends the frames on the descriptor the
 * app passed in ACROCLIP_PREVIEW_FD. A slow reader only costs frames: the
 * graphics thread never waits for the writer, which holds at most one frame.
 *
 * Nothing runs while the preview is hidden. show() and hide() belong to the
 * command thread. Video resets need no hide(): the callback follows the main
 * texture's size.
 */
/** Opens the preview descriptor. False when the app gave none. */
bool initialize();
/** Shows the recording canvas, or `source` on its own while nothing records. */
void show(obs_source_t *source = nullptr);
void hide();
} // namespace acroclip::preview
