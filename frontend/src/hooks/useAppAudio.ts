'use client';

/**
 * Which computer audio a recording captures: everything the computer plays,
 * or only chosen apps (Windows and macOS). Rust reads the choice when a
 * recording starts, so a change applies from the next recording.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { toast } from 'sonner';
import type { PerAppTarget, RecordableApp, RecordingPreferences } from '@/components/RecordingSettings';
import { patchRecordingPreferences } from '@/lib/recording-preferences';

const APP_AUDIO_CHANGED_EVENT = 'meetily-app-audio-changed';
type Scope = { onlyApps: boolean; targets: PerAppTarget[] };

// Settings can unmount before the recorder starts. Keep an unresolved or
// failed edit with the WebView, not with the picker that submitted it.
let edit: { choice: Scope; result: Promise<boolean>; failed: boolean } | null = null;

function save(choice: Scope) {
  const first = choice.targets[0];
  const write = patchRecordingPreferences({
    per_app_recording_enabled: choice.onlyApps,
    per_app_targets: choice.targets,
    // Clear the legacy fields too, otherwise Rust migrates the removed target.
    per_app_target_app: first?.executable ?? null,
    per_app_target_name: first?.name ?? null,
  });
  const current = { choice, failed: false, result: write.then(() => true, () => false) };
  edit = current;
  window.dispatchEvent(new Event(APP_AUDIO_CHANGED_EVENT));
  void write.then(() => {
    if (edit === current) edit = null;
  }, error => {
    if (edit !== current) return;
    current.failed = true;
    window.dispatchEvent(new Event(APP_AUDIO_CHANGED_EVENT));
    toast.error('Could not save which audio to record', { description: String(error) });
  });
}

export async function waitForAppAudioChoice() {
  while (edit) {
    const current = edit;
    const saved = await current.result;
    if (edit !== current) continue; // A newer choice superseded this write.
    if (!saved) throw new Error('Could not save which audio to record. Retry in Settings → Recording.');
    return;
  }
}

const sameApp = (a: { executable: string }, b: { executable: string }) =>
  a.executable.toLowerCase() === b.executable.toLowerCase();

export interface AppAudioChoice {
  loaded: boolean;
  saveFailed: boolean;
  retrySave: () => void;
  /** Record only `targets` rather than all computer audio. */
  onlyApps: boolean;
  targets: PerAppTarget[];
  /** Apps running now, those playing sound first. */
  running: RecordableApp[];
  scanning: boolean;
  setOnlyApps: (value: boolean) => void;
  addApp: (app: RecordableApp | PerAppTarget) => void;
  removeApp: (executable: string) => void;
  scan: () => Promise<void>;
  /** Pick an app that is not running from disk. */
  browse: () => Promise<void>;
  /** Running state of a chosen app. */
  statusOf: (target: PerAppTarget) => 'playing' | 'open' | 'closed' | 'unknown';
}

export function useAppAudio(): AppAudioChoice {
  const [loaded, setLoaded] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [{ onlyApps, targets }, setChoice] = useState<Scope>({ onlyApps: false, targets: [] });
  const [running, setRunning] = useState<RecordableApp[]>([]);
  const [scanState, setScanState] = useState<'idle' | 'scanning' | 'done' | 'failed'>('idle');
  const latest = useRef({ onlyApps, targets });
  latest.current = { onlyApps, targets };

  useEffect(() => {
    let stale = false;
    const sync = () => {
      if (!edit) return;
      stale = true; // The initial read can complete after the first edit.
      latest.current = edit.choice;
      setChoice(edit.choice);
      setSaveFailed(edit.failed);
      setLoaded(true);
    };
    window.addEventListener(APP_AUDIO_CHANGED_EVENT, sync);
    if (edit) sync();
    else {
      void invoke<RecordingPreferences>('get_recording_preferences').then(prefs => {
        if (!stale) setChoice({ onlyApps: !!prefs.per_app_recording_enabled, targets: prefs.per_app_targets ?? [] });
      }).catch(error => console.error('Could not read the computer audio choice:', error)).finally(() => {
        if (!stale) setLoaded(true);
      });
    }
    return () => {
      stale = true;
      window.removeEventListener(APP_AUDIO_CHANGED_EVENT, sync);
    };
  }, []);

  const scan = useCallback(async () => {
    setScanState('scanning');
    try {
      setRunning(await invoke<RecordableApp[]>('get_recordable_apps'));
      setScanState('done');
    } catch (error) {
      console.error('Could not list running apps:', error);
      setScanState('failed');
    }
  }, []);

  // Show which chosen apps are open or playing sound.
  useEffect(() => {
    if (onlyApps && scanState === 'idle') void scan();
  }, [onlyApps, scanState, scan]);

  const addApp = useCallback((app: RecordableApp | PerAppTarget) => {
    const current = latest.current;
    if (current.targets.some((target) => sameApp(target, app))) return;
    save({
      onlyApps: current.onlyApps,
      targets: [...current.targets, { id: app.id || app.executable, name: app.name, executable: app.executable, icon: app.icon ?? null }],
    });
  }, []);

  const removeApp = useCallback((executable: string) => {
    const current = latest.current;
    save({ onlyApps: current.onlyApps, targets: current.targets.filter((target) => !sameApp(target, { executable })) });
  }, []);

  const setOnlyApps = useCallback((value: boolean) => {
    save({ onlyApps: value, targets: latest.current.targets });
  }, []);

  const browse = useCallback(async () => {
    try {
      const app = await invoke<RecordableApp | null>('select_custom_app_executable');
      if (app) addApp(app);
    } catch (error) {
      toast.error('Could not add that app', { description: error instanceof Error ? error.message : String(error) });
    }
  }, [addApp]);

  const statusOf = useCallback(
    (target: PerAppTarget) => {
      if (scanState !== 'done') return 'unknown' as const;
      const match = running.find((app) => sameApp(app, target));
      return match ? (match.has_audio ? ('playing' as const) : ('open' as const)) : ('closed' as const);
    },
    [running, scanState],
  );

  return {
    loaded,
    saveFailed,
    retrySave: () => save(latest.current),
    onlyApps,
    targets,
    running,
    scanning: scanState === 'scanning',
    setOnlyApps,
    addApp,
    removeApp,
    scan,
    browse,
    statusOf,
  };
}
