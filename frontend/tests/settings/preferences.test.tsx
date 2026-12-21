import React from 'react';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

const track = mock(async (_event: string) => {});
const saved = mock(() => {});
const failed = mock(() => {});
const load = mock(async () => {});
const update = mock(async (_settings: object) => {});
const read = mock(async () => ({
  auto_save: true, file_format: 'mp4', save_folder: 'Fixture',
  per_app_recording_enabled: true, preferred_mic_device: 'USB (input)',
}));
const write = mock(async (_settings: object) => {});
const mixed = {
  respect_do_not_disturb: true,
  notification_preferences: {
    show_recording_started: false,
    show_recording_stopped: true,
    show_system_errors: true,
  },
};
let settings: typeof mixed | null;
let loading: boolean;
let root: ReactTestRenderer;

mock.module('@/lib/analytics', () => ({ default: { track } }));
// Automatic export has its own IPC fixture in auto-export.test.tsx.
mock.module('@/components/AutoExportSettings', () => ({ AutoExportSettings: () => null }));
mock.module('sonner', () => ({ toast: { error: failed, success: saved } }));
mock.module('@tauri-apps/api/core', () => ({
  invoke: async (cmd: string, args: { preferences: object }) => {
    if (cmd === 'get_recording_preferences') return read();
    if (cmd === 'set_recording_preferences') return write(args.preferences);
    throw new Error(`Unexpected command ${cmd}`);
  },
}));
mock.module('@/contexts/ConfigContext', () => ({
  useConfig: () => ({
    loadPreferences: load, notificationSettings: settings, isLoadingPreferences: loading,
    updateNotificationSettings: update, recordingsLocation: null,
  }),
}));
const { PreferenceSettings } = await import('@/components/PreferenceSettings');
const { RecordingSettings } = await import('@/components/RecordingSettings');
const { Switch } = await import('@/components/ui/switch');

beforeEach(() => {
  for (const fn of [track, saved, failed, load, update, read, write]) fn.mockClear();
  loading = true;
  settings = null;
  let name = 'Jay';
  Object.assign(globalThis, {
    window: new EventTarget(),
    localStorage: {
      getItem: (key: string) => key === 'meetily_user_name' ? name : null,
      setItem: (_key: string, value: string) => { name = value; },
    },
    document: { documentElement: { getAttribute: () => 'midnight' } },
  });
});
afterEach(() => act(() => root.unmount()));

test('General offers themes while preferences load and preserves separate notification flags on read', async () => {
  await act(async () => { root = create(<PreferenceSettings />); });
  const themes = root.root.findAllByProps({ type: 'radio' });
  expect(themes.map(({ props }) => props.value)).toEqual(['midnight', 'vanilla', 'charcoal', 'deep-night', 'system']);
  expect(themes.filter(({ props }) => props.checked).map(({ props }) => props.value)).toEqual(['midnight']);
  expect(root.root.findAllByProps({ 'data-af-preview': 'deep-night' })).toHaveLength(1);
  expect(root.root.findAllByType(Switch)).toHaveLength(0);
  expect(root.root.findByType('strong').children).toEqual(['Jay (You)']);
  const nameChanged = mock(() => {});
  window.addEventListener('af-user-name', nameChanged);
  const field = root.root.find(node => node.type === 'input' && node.props.id === 'user-name');
  act(() => field.props.onChange({ target: { value: 'Iris ' } }));
  expect(root.root.findByType('strong').children).toEqual(['Iris (You)']);
  expect(nameChanged).toHaveBeenCalledTimes(1);
  settings = mixed;
  loading = false;
  await act(async () => root.update(<PreferenceSettings />));
  expect(load).toHaveBeenCalledTimes(1);
  expect(update).not.toHaveBeenCalled();
  expect(root.root.findByType(Switch).props.checked).toBe(false);
  expect(track.mock.calls.map(([event]) => event)).toEqual(['preferences_viewed']);
});

test('notification saves retain focus, prevent a second write, and recover on rejection', async () => {
  loading = false;
  settings = mixed;
  let reject!: (error: Error) => void;
  update.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
  await act(async () => { root = create(<PreferenceSettings />); });
  const control = root.root.findByType(Switch);
  act(() => { void control.props.onCheckedChange(true); });
  expect(control.props.checked).toBe(true);
  expect(control.props.disabled).toBeFalsy();
  expect(control.props['aria-disabled']).toBe(true);
  await act(async () => { await control.props.onCheckedChange(false); });
  expect(update).toHaveBeenCalledTimes(1);
  expect(update.mock.calls[0][0]).toEqual({
    ...mixed, notification_preferences: { ...mixed.notification_preferences, show_recording_started: true },
  });
  await act(async () => reject(new Error('offline')));
  expect(failed).toHaveBeenCalledTimes(1);
  expect(control.props.checked).toBe(false);
  expect(control.props['aria-disabled']).toBe(false);
  expect(track.mock.calls.map(([event]) => event)).toEqual(['preferences_viewed']);
});

test('failed reads do not imply audio is saved; a failed switch restores the last confirmed state', async () => {
  read.mockRejectedValueOnce(new Error('offline'));
  await act(async () => { root = create(<RecordingSettings />); });
  expect(root.root.findAllByType(Switch)).toHaveLength(0);
  expect(write).not.toHaveBeenCalled();
  await act(async () => { await root.root.findByType('button').props.onClick(); });
  const control = root.root.findByType(Switch);
  expect(control.props.id).toBe('save-audio');
  expect(control.props.checked).toBe(true);
  write.mockRejectedValueOnce(new Error('offline'));
  await act(async () => { await control.props.onCheckedChange(false); });
  expect(control.props.checked).toBe(true);
  expect(failed).toHaveBeenCalledTimes(1);
  expect(saved).not.toHaveBeenCalled();
  expect(track).not.toHaveBeenCalled();
  await act(async () => { await control.props.onCheckedChange(false); });
  expect(control.props.checked).toBe(false);
  expect(write.mock.calls.at(-1)?.[0]).toMatchObject({
    auto_save: false, per_app_recording_enabled: true, preferred_mic_device: 'USB (input)',
  });
  expect(saved).toHaveBeenCalledTimes(1);
});
