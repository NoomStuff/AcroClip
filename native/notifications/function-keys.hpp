#pragma once
#include <string>

/**
 * The XKB name this session gives F13 to F24, or an empty string when it gives the key none. Most
 * layouts call F16 XF86Launch7, leave F19 out, and have no key named F16 at all.
 */
std::string functionKeyName(int number);
/** A portal trigger such as CTRL+F16 in the names this session uses, or an empty string when no key can press it. */
std::string sessionTrigger(const std::string &trigger);
/** Prints the names as JSON, keyed by F13 to F24. */
int printFunctionKeys();
