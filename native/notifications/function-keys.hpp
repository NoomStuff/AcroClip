#pragma once
#include <string>

std::string functionKeyName(int number);
std::string sessionTrigger(const std::string &trigger);
int printFunctionKeys();
/** Waits until a key is let go on X11, by its keysym name. Returns 3 when the key can't be found. */
int waitForRelease(const std::string &name);
