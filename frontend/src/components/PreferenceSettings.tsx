"use client"

import { useEffect, useState, useRef } from "react"
import { Switch } from "./ui/switch"
import { Input } from "./ui/input"
import { Button } from "./ui/button"
import { Skeleton } from "./ui/surface"
import { FolderCog, FolderOpen } from "lucide-react"
import { invoke } from "@tauri-apps/api/core"
import { toast } from "sonner"
import Analytics from "@/lib/analytics"
import { useConfig } from "@/contexts/ConfigContext"
import { readUserName, saveUserName } from "@/hooks/useUserName"
import { ThemePicker } from "@/components/settings/ThemePicker"
import { AutoExportSettings } from "./AutoExportSettings"
import { patchRecordingPreferences } from "@/lib/recording-preferences"
import { displaySpeaker } from "@/utils/speakerUtils"
import { tNow, useI18n } from "@/i18n"

export function PreferenceSettings() {
  const { t } = useI18n();
  const {
    notificationSettings,
    recordingsLocation,
    isLoadingPreferences,
    loadPreferences,
    updateNotificationSettings,
    updateRecordingsLocation,
  } = useConfig();
  const [isChoosingRecordingsFolder, setIsChoosingRecordingsFolder] = useState(false);

  const [requested, setRequested] = useState(false);
  const [pendingNotifications, setPendingNotifications] = useState<boolean | null>(null);
  const hasTrackedViewRef = useRef(false);
  const loading = !requested || isLoadingPreferences;
  const preferences = notificationSettings?.notification_preferences;
  const notificationsEnabled = pendingNotifications ?? Boolean(preferences?.show_recording_started && preferences.show_recording_stopped);

  const [userName, setUserName] = useState(readUserName);
  const changeName = (name: string) => {
    setUserName(name);
    if (!saveUserName(name)) {
      toast.error('Could not save your name', { id: 'save-user-name' });
    }
  };

  // Theme and name are local. Keep them usable while native preferences load.
  useEffect(() => {
    setRequested(true);
    void loadPreferences();
  }, [loadPreferences]);

  useEffect(() => {
    if (hasTrackedViewRef.current || (!preferences && loading)) return;
    hasTrackedViewRef.current = true;
    void Analytics.track('preferences_viewed', {
      notifications_enabled: preferences?.show_recording_started ? 'true' : 'false',
    }).catch(console.error);
  }, [preferences, loading]);

  // A read must never write back a temporary default or change a user's
  // separate start/stop preferences. Only a deliberate toggle updates both.
  const changeNotifications = async (enabled: boolean) => {
    if (!notificationSettings || pendingNotifications !== null) return;
    setPendingNotifications(enabled);
    try {
      await updateNotificationSettings({
        ...notificationSettings,
        notification_preferences: {
          ...notificationSettings.notification_preferences,
          show_recording_started: enabled,
          show_recording_stopped: enabled,
        },
      });
      void Analytics.track('notification_settings_changed', { notifications_enabled: String(enabled) }).catch(console.error);
    } catch {
      toast.error('Could not save notification settings');
    } finally {
      setPendingNotifications(null);
    }
  };

  const handleOpenFolder = async () => {
    try {
      await invoke('open_recordings_folder');
      void Analytics.track('storage_folder_opened', { folder_type: 'recordings' }).catch(console.error);
    } catch (error) {
      toast.error('Could not open the recordings folder', { description: String(error) });
    }
  };

  const handleChangeRecordingsFolder = async () => {
    if (isChoosingRecordingsFolder) return;

    setIsChoosingRecordingsFolder(true);
    try {
      const selectedFolder = await invoke<string | null>('select_recording_folder');
      if (!selectedFolder) return;

      await patchRecordingPreferences({ save_folder: selectedFolder });
      updateRecordingsLocation(selectedFolder);
      toast.success(tNow('settings.recordingsFolderUpdated'));
      Analytics.track('recordings_folder_changed', { source: 'preferences' }).catch(console.error);
    } catch (error) {
      console.error('Failed to change recordings folder:', error);
      toast.error(tNow('settings.couldNotUpdateRecordingsFolder'), {
        description: String(error),
      });
    } finally {
      setIsChoosingRecordingsFolder(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Appearance / Theme Section */}
      <div className="rounded-xl border border-af-border bg-af-panel-2/50 p-4 [container:themes/inline-size] pane-lg:p-5">
        <h3 className="text-[15px] font-semibold text-af-text mb-1">{t('settings.themeTitle')}</h3>
        <p className="mb-4 text-[13px] text-af-text-3">{t('settings.themeDescription')}</p>
        <ThemePicker />
      </div>

      {/* Your Name Section */}
      <div className="rounded-xl border border-af-border bg-af-panel-2/50 p-4 pane-lg:p-5">
        <h3 className="mb-1 text-[15px] font-semibold text-af-text"><label htmlFor="user-name">Your name</label></h3>
        <p id="user-name-help" className="mb-3 text-[13px] leading-relaxed text-af-text-3 [overflow-wrap:anywhere]">
          Your microphone appears as <strong>{displaySpeaker('You', userName.trim())}</strong> in transcripts.
          Other speakers have separate labels.
        </p>
        <Input
          id="user-name"
          aria-describedby="user-name-help"
          type="text"
          value={userName}
          onChange={(e) => changeName(e.target.value)}
          placeholder={t('settings.yourNamePlaceholder')}
          className="max-w-sm bg-af-panel"
        />
      </div>

      {/* Notifications Section */}
      <div className="rounded-xl border border-af-border bg-af-panel-2/50 p-4 pane-lg:p-5">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h3 className="mb-1 text-[15px] font-semibold text-af-text"><label htmlFor="meeting-notifications">{t('settings.notificationsTitle')}</label></h3>
            <p id="notifications-help" className="text-[13px] text-af-text-3">{t('settings.notificationsDescription')}</p>
          </div>
          {notificationSettings ? (
            <Switch
              id="meeting-notifications"
              aria-describedby="notifications-help"
              aria-disabled={pendingNotifications !== null}
              checked={notificationsEnabled}
              onCheckedChange={changeNotifications}
            />
          ) : loading ? (
            <Skeleton className="h-5 w-9 shrink-0 rounded-full" aria-label="Loading notifications" />
          ) : (
            <Button size="sm" variant="secondary" onClick={loadPreferences} aria-label="Retry loading notifications">Retry</Button>
          )}
        </div>
      </div>

      <AutoExportSettings />

      {/* Data Storage Locations Section */}
      <div className="rounded-xl border border-af-border bg-af-panel-2/50 p-4 pane-lg:p-5">
        <h3 className="text-[15px] font-semibold text-af-text">{t('settings.meetingRecordings')}</h3>
        {recordingsLocation ? (
          <p className="mt-2 break-all rounded-lg border border-af-border bg-af-panel px-3 py-2 font-mono text-xs text-af-text-2">
            {recordingsLocation}
          </p>
        ) : loading ? (
          <Skeleton className="mt-2 h-9" aria-label="Loading recordings folder" />
        ) : (
          <p className="mt-2 text-sm text-af-danger">Couldn’t load the recordings folder.</p>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          <Button variant="secondary" size="sm" onClick={handleChangeRecordingsFolder} disabled={!recordingsLocation} loading={isChoosingRecordingsFolder}>
            {!isChoosingRecordingsFolder && <FolderCog />}
            {t(isChoosingRecordingsFolder ? 'settings.choosingFolder' : 'settings.changeFolder')}
          </Button>
          <Button variant="ghost" size="sm" onClick={handleOpenFolder} disabled={isChoosingRecordingsFolder}>
            <FolderOpen />
            {t('settings.openFolder')}
          </Button>
          {!recordingsLocation && !loading && <Button size="sm" variant="outline" onClick={loadPreferences}>Retry</Button>}
        </div>
        <p className="mt-3 text-xs leading-relaxed text-af-text-3">
          Models, templates and the database stay in Meetily&apos;s app data folder.
        </p>
      </div>
    </div>
  )
}
