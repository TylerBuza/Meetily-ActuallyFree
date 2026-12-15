import { invoke } from '@tauri-apps/api/core';
import type { RecordingPreferences } from '@/components/RecordingSettings';

// The native setter replaces the entire record. Serialize the read as well as
// the write across pickers and routes so a late gain/folder save cannot restore
// a previous all-audio scope. Each caller still receives its own rejection.
let writes = Promise.resolve();

export function patchRecordingPreferences(patch: Partial<RecordingPreferences>) {
  const write = writes.then(async () => {
    const current = await invoke<RecordingPreferences>('get_recording_preferences');
    const preferences = { ...current, ...patch };
    await invoke('set_recording_preferences', { preferences });
    return preferences;
  });
  writes = write.then(() => {}, () => {});
  return write;
}
