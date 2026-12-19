import React, { useState, useEffect, useCallback } from 'react';
import { Switch } from '@/components/ui/switch';
import { AlertTriangle, FolderCog, FolderOpen } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { invoke } from '@tauri-apps/api/core';
import Analytics from '@/lib/analytics';
import { toast } from 'sonner';
import { useConfig } from '@/contexts/ConfigContext';
import { patchRecordingPreferences } from '@/lib/recording-preferences';

/** A running app that can be recorded on its own (Windows and macOS). */
export interface RecordableApp {
  id: string;
  name: string;
  executable: string;
  pid: number | null;
  /** Playing sound right now (Windows). */
  has_audio: boolean;
  icon: string | null;
}

export interface PerAppTarget {
  id: string;
  name: string;
  executable: string;
  icon?: string | null;
}

export interface RecordingPreferences {
  save_folder: string;
  auto_save: boolean;
  file_format: string;
  preferred_mic_device: string | null;
  preferred_system_device: string | null;
  /** Extra mic loudness after normalize (0.5–3.0). */
  mic_gain?: number;
  /** System-audio gain before metering, transcription, and recording (0.5–3.0). */
  system_gain?: number;
  /** Faster real-time streaming mode: cuts audio segments frequently (~3.5s) with fast pause detection (350ms). */
  real_time_transcription?: boolean;
  /** Record only `per_app_targets` instead of all computer audio. */
  per_app_recording_enabled?: boolean;
  /** Older single-app format; kept equal to the first target. */
  per_app_target_app?: string | null;
  per_app_target_name?: string | null;
  per_app_targets?: PerAppTarget[];
}

interface RecordingSettingsProps {
  onSave?: (preferences: RecordingPreferences) => void;
}

export function RecordingSettings({ onSave }: RecordingSettingsProps) {
  const { updateRecordingsLocation } = useConfig();
  const [preferences, setPreferences] = useState<RecordingPreferences | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [isChoosingFolder, setIsChoosingFolder] = useState(false);

  // This snapshot belongs to the form. ConfigProvider owns device choices;
  // this read can be older than a switch even if it finishes after the save.
  const loadPreferences = useCallback(async () => {
    setLoading(true);
    try {
      setPreferences(await invoke<RecordingPreferences>('get_recording_preferences'));
    } catch {
      // If the read fails we don't know whether audio is being saved.
      setPreferences(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void loadPreferences(); }, [loadPreferences]);

  const handleAutoSaveToggle = async (enabled: boolean) => {
    if (saving || isChoosingFolder || !preferences) return;
    setSaving(true);
    setPreferences({ ...preferences, auto_save: enabled });
    try {
      // Merge only this switch with the most recent device and capture scope.
      const saved = await patchRecordingPreferences({ auto_save: enabled });
      setPreferences(saved);
      onSave?.(saved);
      toast.success('Recording settings saved');
      void Analytics.track('auto_save_recording_toggled', { enabled: String(enabled) }).catch(console.error);
    } catch (error) {
      // Never leave the switch promising that a failed privacy change applied.
      setPreferences(preferences);
      toast.error('Could not save recording settings', { description: String(error) });
    } finally {
      setSaving(false);
    }
  };

  const handleOpenFolder = async () => {
    try {
      await invoke('open_recordings_folder');
    } catch (error) {
      console.error('Failed to open recordings folder:', error);
      toast.error('Could not open recordings folder', {
        description: String(error),
      });
    }
  };

  const handleChangeFolder = async () => {
    if (isChoosingFolder) return;

    setIsChoosingFolder(true);
    try {
      const selectedFolder = await invoke<string | null>('select_recording_folder');
      if (!selectedFolder) return;

      const newPreferences = await patchRecordingPreferences({ save_folder: selectedFolder });
      setPreferences(newPreferences);
      updateRecordingsLocation(selectedFolder);
      onSave?.(newPreferences);
      toast.success('Recordings folder updated');
      Analytics.track('recordings_folder_changed', { source: 'recording_settings' }).catch(console.error);
    } catch (error) {
      console.error('Failed to change recordings folder:', error);
      toast.error('Could not update recordings folder', {
        description: String(error),
      });
    } finally {
      setIsChoosingFolder(false);
    }
  };

  if (loading) {
    return (
      <div className="space-y-3" aria-busy="true" aria-label="Loading recording settings">
        <div className="af-skeleton h-20 rounded-2xl" />
        <div className="af-skeleton h-28 rounded-2xl" />
      </div>
    );
  }

  if (!preferences) {
    return (
      <div role="alert" className="flex items-center justify-between gap-3 rounded-xl border border-af-danger/30 bg-af-danger/10 p-4 text-sm text-af-danger">
        Couldn’t load recording settings.
        <Button variant="secondary" size="sm" onClick={loadPreferences}>Retry</Button>
      </div>
    );
  }

  return (
    <div className="min-w-0 max-w-full space-y-5">
      <div className="flex min-w-0 items-center justify-between gap-4 rounded-2xl border border-af-border bg-af-panel-2/40 p-5">
        <div className="min-w-0 flex-1">
          <h3 className="text-[15px] font-semibold text-af-text"><label htmlFor="save-audio">Save audio</label></h3>
          <p id="save-audio-help" className="mt-0.5 text-[13px] leading-relaxed text-af-text-3">
            Keep each meeting's audio so you can play it back, fix who said what, and transcribe it again later.
          </p>
        </div>
        <Switch
          id="save-audio"
          aria-describedby="save-audio-help"
          checked={preferences.auto_save}
          onCheckedChange={handleAutoSaveToggle}
          aria-disabled={saving || isChoosingFolder}
        />
      </div>

      {preferences.auto_save ? (
        <div className="min-w-0 rounded-2xl border border-af-border bg-af-panel-2/40 p-5">
          <h3 className="text-[15px] font-semibold text-af-text">Where recordings are saved</h3>
          <p className="mt-2 break-all rounded-lg border border-af-border bg-af-panel px-3 py-2 font-mono text-xs text-af-text-2">
            {preferences.save_folder || 'Default folder'}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button variant="secondary" size="sm" onClick={handleChangeFolder} disabled={isChoosingFolder || saving} loading={isChoosingFolder}>
              {!isChoosingFolder && <FolderCog />}
              Change folder
            </Button>
            <Button variant="ghost" size="sm" onClick={handleOpenFolder} disabled={isChoosingFolder}>
              <FolderOpen />
              Open folder
            </Button>
          </div>
          <p className="mt-3 text-xs text-af-text-4">
            Saved as {preferences.file_format.toUpperCase()} files named recording_YYYYMMDD_HHMMSS.{preferences.file_format}.
          </p>
        </div>
      ) : (
        <Alert variant="warning">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Audio isn't being saved</AlertTitle>
          <AlertDescription className="text-af-text-2">
            Transcripts are kept, but you won't be able to play meetings back or transcribe them again. Turn on Save audio to keep it.
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}
