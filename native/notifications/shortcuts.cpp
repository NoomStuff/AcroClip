#include "shortcuts.hpp"
#include "function-keys.hpp"
#include <gio/gio.h>
#include <gio/gunixinputstream.h>
#include <json.hpp>
#include <unistd.h>
#include <cstdio>
#include <functional>
#include <map>
#include <memory>
#include <string>
#include <vector>

// Global shortcuts through the desktop portal. Chromium's own portal client refuses GNOME and
// can't say what the desktop answered, so a shortcut nobody allowed looked registered.
namespace {
using json = nlohmann::json;
constexpr const char *desktop = "org.freedesktop.portal.Desktop";
constexpr const char *desktopPath = "/org/freedesktop/portal/desktop";
constexpr const char *shortcutsInterface = "org.freedesktop.portal.GlobalShortcuts";
constexpr const char *requestInterface = "org.freedesktop.portal.Request";
constexpr const char *sessionInterface = "org.freedesktop.portal.Session";

struct Shortcut {
  std::string id, description, trigger;
};

void emit(const json &value) {
  const std::string line = value.dump(-1, ' ', false, json::error_handler_t::replace) + "\n";
  fputs(line.c_str(), stdout);
  fflush(stdout);
}

class Portal {
public:
  Portal() : loop(g_main_loop_new(nullptr, FALSE)) {}

  int run() {
    GError *error = nullptr;
    connection = g_bus_get_sync(G_BUS_TYPE_SESSION, nullptr, &error);
    if (!connection) {
      unavailable(error ? error->message : "No session bus");
      g_clear_error(&error);
      return 3;
    }
    // The portal learns which app this is from the connection's first call. Older portals have no
    // registry and read the app from its systemd scope instead, so a failure here is fine.
    if (GVariant *reply = g_dbus_connection_call_sync(connection, desktop, desktopPath, "org.freedesktop.host.portal.Registry", "Register",
                                                      g_variant_new("(sa{sv})", "dev.acroclip.app", nullptr), nullptr, G_DBUS_CALL_FLAGS_NONE, -1, nullptr, &error))
      g_variant_unref(reply);
    else {
      fprintf(stderr, "Shortcut portal registration: %s\n", error->message);
      g_clear_error(&error);
    }
    g_dbus_connection_signal_subscribe(
        connection, desktop, shortcutsInterface, "Activated", desktopPath, nullptr, G_DBUS_SIGNAL_FLAGS_NONE,
        [](GDBusConnection *, const char *, const char *, const char *, const char *, GVariant *parameters, gpointer self) {
          static_cast<Portal *>(self)->activated(parameters);
        },
        this, nullptr);
    g_dbus_connection_signal_subscribe(
        connection, desktop, sessionInterface, "Closed", nullptr, nullptr, G_DBUS_SIGNAL_FLAGS_NONE,
        [](GDBusConnection *, const char *, const char *path, const char *, const char *, GVariant *, gpointer self) {
          auto *portal = static_cast<Portal *>(self);
          if (portal->session == path) {
            portal->session.clear();
            emit({{"event", "lost"}});
          }
        },
        this, nullptr);
    // A restarted portal forgets every session without closing it.
    g_bus_watch_name_on_connection(
        connection, desktop, G_BUS_NAME_WATCHER_FLAGS_NONE, nullptr,
        [](GDBusConnection *, const char *, gpointer self) {
          auto *portal = static_cast<Portal *>(self);
          if (portal->session.empty()) return;
          portal->session.clear();
          emit({{"event", "lost"}});
        },
        this, nullptr);
    GInputStream *input = g_unix_input_stream_new(STDIN_FILENO, FALSE);
    lines = g_data_input_stream_new(input);
    g_object_unref(input);
    readLine();
    g_main_loop_run(loop);
    closeSession();
    g_dbus_connection_flush_sync(connection, nullptr, nullptr);
    return 0;
  }

private:
  GMainLoop *loop;
  GDBusConnection *connection = nullptr;
  GDataInputStream *lines = nullptr;
  std::string session;
  /** The app's ID for each one sent to the desktop. */
  std::map<std::string, std::string> requestedIds;
  unsigned sequence = 0;
  /** Only the newest bind's answers count. */
  unsigned generation = 0;

  void unavailable(const std::string &reason) { emit({{"event", "unavailable"}, {"reason", reason}}); }

  void readLine() {
    g_data_input_stream_read_line_async(
        lines, G_PRIORITY_DEFAULT, nullptr,
        [](GObject *, GAsyncResult *result, gpointer data) {
          auto *self = static_cast<Portal *>(data);
          char *line = g_data_input_stream_read_line_finish(self->lines, result, nullptr, nullptr);
          if (!line) {
            g_main_loop_quit(self->loop);
            return;
          }
          const json command = json::parse(line, nullptr, false);
          g_free(line);
          if (command.is_object() && command.value("action", "") == "bind" && command.contains("shortcuts") && command["shortcuts"].is_array()) {
            std::vector<Shortcut> shortcuts;
            for (const auto &item : command["shortcuts"])
              if (item.is_object()) shortcuts.push_back({item.value("id", ""), item.value("description", ""), item.value("trigger", "")});
            shortcuts = self->reachable(std::move(shortcuts));
            self->bind(std::move(shortcuts));
          }
          self->readLine();
        },
        this);
  }

  /** The shortcuts this keyboard layout has a key for, in its own names. The rest are reported. */
  std::vector<Shortcut> reachable(std::vector<Shortcut> shortcuts) {
    std::vector<Shortcut> usable;
    json missing = json::array();
    requestedIds.clear();
    for (auto &shortcut : shortcuts) {
      const std::string trigger = sessionTrigger(shortcut.trigger), requested = shortcut.id;
      if (trigger.empty()) {
        missing.push_back(requested);
        continue;
      }
      // The desktop remembers a key by ID, so one it stored under a name no key has needs a new ID.
      if (trigger != shortcut.trigger) shortcut.id += "@" + trigger;
      shortcut.trigger = trigger;
      requestedIds[shortcut.id] = requested;
      usable.push_back(std::move(shortcut));
    }
    if (!missing.empty()) emit({{"event", "missing"}, {"ids", missing}});
    return usable;
  }

  std::string requestedId(const char *id) const {
    const auto found = requestedIds.find(id);
    return found == requestedIds.end() ? id : found->second;
  }

  void closeSession() {
    if (session.empty()) return;
    g_dbus_connection_call(connection, desktop, session.c_str(), sessionInterface, "Close", nullptr, nullptr, G_DBUS_CALL_FLAGS_NONE, 3000, nullptr, nullptr, nullptr);
    session.clear();
  }

  struct Pending {
    Portal *portal;
    unsigned generation;
    guint subscription = 0;
    std::function<void(unsigned, GVariant *)> answered;
    std::function<void(const std::string &)> failed;
  };

  std::string token() { return "acroclip" + std::to_string(getpid()) + "_" + std::to_string(++sequence); }

  /** Calls a portal method and hands over the Response of the request it starts. */
  void request(const char *method, const std::string &handleToken, GVariant *parameters, std::function<void(unsigned, GVariant *)> answered,
               std::function<void(const std::string &)> failed) {
    auto *pending = new Pending{this, generation, 0, std::move(answered), std::move(failed)};
    std::string sender = g_dbus_connection_get_unique_name(connection) + 1;
    for (char &letter : sender)
      if (letter == '.') letter = '_';
    const std::string path = std::string(desktopPath) + "/request/" + sender + "/" + handleToken;
    // Subscribed before the call, so an immediate answer isn't missed.
    pending->subscription = g_dbus_connection_signal_subscribe(
        connection, desktop, requestInterface, "Response", path.c_str(), nullptr, G_DBUS_SIGNAL_FLAGS_NONE,
        [](GDBusConnection *, const char *, const char *, const char *, const char *, GVariant *value, gpointer data) {
          auto *waiting = static_cast<Pending *>(data);
          const guint subscription = waiting->subscription;
          GDBusConnection *bus = waiting->portal->connection;
          guint32 response = 2;
          GVariant *results = nullptr;
          if (g_variant_is_of_type(value, G_VARIANT_TYPE("(ua{sv})"))) g_variant_get(value, "(u@a{sv})", &response, &results);
          if (waiting->generation == waiting->portal->generation) waiting->answered(response, results);
          if (results) g_variant_unref(results);
          g_dbus_connection_signal_unsubscribe(bus, subscription);
        },
        pending, [](gpointer data) { delete static_cast<Pending *>(data); });
    struct Call {
      Portal *portal;
      unsigned generation;
      guint subscription;
      std::function<void(const std::string &)> failed;
    };
    g_dbus_connection_call(
        connection, desktop, desktopPath, shortcutsInterface, method, parameters, G_VARIANT_TYPE("(o)"), G_DBUS_CALL_FLAGS_NONE, G_MAXINT, nullptr,
        [](GObject *source, GAsyncResult *result, gpointer data) {
          std::unique_ptr<Call> call(static_cast<Call *>(data));
          GError *error = nullptr;
          if (GVariant *reply = g_dbus_connection_call_finish(G_DBUS_CONNECTION(source), result, &error)) {
            g_variant_unref(reply);
            return;
          }
          const std::string message = error ? error->message : "The portal refused the request";
          g_clear_error(&error);
          g_dbus_connection_signal_unsubscribe(G_DBUS_CONNECTION(source), call->subscription);
          if (call->generation == call->portal->generation) call->failed(message);
        },
        new Call{this, generation, pending->subscription, pending->failed});
  }

  void bind(std::vector<Shortcut> shortcuts) {
    generation++;
    closeSession();
    if (shortcuts.empty()) {
      emit({{"event", "bound"}, {"ids", json::array()}});
      return;
    }
    const std::string handleToken = token();
    GVariantBuilder options;
    g_variant_builder_init(&options, G_VARIANT_TYPE_VARDICT);
    g_variant_builder_add(&options, "{sv}", "handle_token", g_variant_new_string(handleToken.c_str()));
    g_variant_builder_add(&options, "{sv}", "session_handle_token", g_variant_new_string(token().c_str()));
    request(
        "CreateSession", handleToken, g_variant_new("(a{sv})", &options),
        [this, shortcuts](unsigned response, GVariant *results) {
          const char *handle = nullptr;
          if (response != 0 || !results || !(g_variant_lookup(results, "session_handle", "&s", &handle) || g_variant_lookup(results, "session_handle", "&o", &handle))) {
            unavailable("The portal opened no shortcut session");
            return;
          }
          session = handle;
          bindSession(shortcuts);
        },
        [this](const std::string &message) { unavailable(message); });
  }

  void bindSession(const std::vector<Shortcut> &shortcuts) {
    const std::string handleToken = token();
    GVariantBuilder list, options;
    g_variant_builder_init(&list, G_VARIANT_TYPE("a(sa{sv})"));
    for (const auto &shortcut : shortcuts) {
      GVariantBuilder details;
      g_variant_builder_init(&details, G_VARIANT_TYPE_VARDICT);
      g_variant_builder_add(&details, "{sv}", "description", g_variant_new_string(shortcut.description.c_str()));
      g_variant_builder_add(&details, "{sv}", "preferred_trigger", g_variant_new_string(shortcut.trigger.c_str()));
      g_variant_builder_add(&list, "(sa{sv})", shortcut.id.c_str(), &details);
    }
    g_variant_builder_init(&options, G_VARIANT_TYPE_VARDICT);
    g_variant_builder_add(&options, "{sv}", "handle_token", g_variant_new_string(handleToken.c_str()));
    request(
        "BindShortcuts", handleToken, g_variant_new("(oa(sa{sv})sa{sv})", session.c_str(), &list, "", &options),
        [this](unsigned response, GVariant *results) {
          if (response != 0) {
            closeSession();
            emit({{"event", "denied"}});
            return;
          }
          json ids = json::array();
          if (GVariant *bound = results ? g_variant_lookup_value(results, "shortcuts", G_VARIANT_TYPE("a(sa{sv})")) : nullptr) {
            GVariantIter iterator;
            g_variant_iter_init(&iterator, bound);
            const char *id = nullptr;
            GVariant *details = nullptr;
            while (g_variant_iter_next(&iterator, "(&s@a{sv})", &id, &details)) {
              // GNOME and KDE keep a shortcut whose key the user removed, with an empty trigger.
              const char *trigger = nullptr;
              if (!g_variant_lookup(details, "trigger_description", "&s", &trigger) || *trigger) ids.push_back(requestedId(id));
              g_variant_unref(details);
            }
            g_variant_unref(bound);
          }
          emit({{"event", "bound"}, {"ids", ids}});
        },
        [this](const std::string &message) {
          closeSession();
          unavailable(message);
        });
    // A desktop that already knows the shortcuts answers at once. Until then it may be asking the user.
    emit({{"event", "requested"}});
  }

  void activated(GVariant *parameters) {
    if (!g_variant_is_of_type(parameters, G_VARIANT_TYPE("(osta{sv})"))) return;
    const char *handle = nullptr, *id = nullptr;
    g_variant_get_child(parameters, 0, "&o", &handle);
    g_variant_get_child(parameters, 1, "&s", &id);
    if (session == handle) emit({{"event", "activated"}, {"id", requestedId(id)}});
  }
};
} // namespace

int runShortcuts() { return Portal().run(); }
