import { CircleDot, Clapperboard, Gamepad2, PanelTop, TriangleAlert, Volume2 } from "lucide-react";
import { notificationActions } from "../../shared/notifications";
import type { NotificationEditableKey, NotificationPreferenceKey, NotificationPreferences } from "../../shared/notifications";
import { Toggle } from "./ui";

const rows = [
   { action: "saveClip", label: "Save clip", detail: "While a clip saves, and when it's done.", icon: Clapperboard },
   { action: "capture", label: "Capture started and stopped", detail: "When you turn capture on or off.", icon: CircleDot },
   { action: "source", label: "Game and app changes", detail: "When Auto finds a game, or the app you capture closes or comes back.", icon: Gamepad2 },
   { action: "error", label: "Errors and warnings", detail: "When capture or a save fails, the screen is lost, or storage is low.", icon: TriangleAlert },
] as const;

export function NotificationSettings({
   value,
   onChange,
}: {
   value: NotificationPreferences;
   onChange: (key: NotificationEditableKey, enabled: boolean) => void;
}) {
   return (
      <div className="notification-settings" role="group" aria-label="Notification preferences">
         <header>
            <h2>Choose how you're notified</h2>
            <span aria-hidden="true">
               <PanelTop size={18} />
               Banner
            </span>
            <span aria-hidden="true">
               <Volume2 size={18} />
               Sound
            </span>
         </header>
         <div className="rows">
            {rows.map(({ action, label, detail, icon: Icon }) => {
               const keys: { banner: NotificationPreferenceKey; sound?: NotificationEditableKey } = notificationActions[action];
               const banner = keys.banner;
               const sound = keys.sound;
               const locked = banner === "notificationErrorBanner";
               return (
                  <div className="settings-row settings-surface" key={action}>
                     <Icon className="settings-row-icon" size={21} aria-hidden="true" />
                     <div className="settings-row-copy">
                        <span className="field-label">{label}</span>
                        <p className="field-detail">{detail}</p>
                     </div>
                     <div className="notification-switch" {...(locked ? { "data-tooltip": "These banners are always on" } : {})}>
                        <Toggle
                           labelHidden
                           label={`${label} banner`}
                           checked={locked || value[banner]}
                           disabled={locked}
                           onChange={(enabled) => {
                              if (banner !== "notificationErrorBanner") onChange(banner, enabled);
                           }}
                        />
                     </div>
                     {/* Apps and games come and go mid-game, so those never make a sound. */}
                     <div className="notification-switch">
                        {sound && <Toggle labelHidden label={`${label} sound`} checked={value[sound]} onChange={(enabled) => onChange(sound, enabled)} />}
                     </div>
                  </div>
               );
            })}
         </div>
      </div>
   );
}
