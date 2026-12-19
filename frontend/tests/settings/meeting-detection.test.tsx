import React from 'react';
import { act } from 'react-test-renderer';
import { beforeEach, expect, mock, test } from 'bun:test';
import { renderLocalized } from '../i18n/render';
import { loadLabsPreferences } from '../../src/lib/labs';

const fixture = {
  enabled: true, interval_secs: 15,
  meeting_apps: ['Teams.exe', 'Zoom.exe'], ignored_apps: ['lghub'], notify: true,
};
let settings: typeof fixture;
let writeDetection: () => Promise<void>;
const invoke = mock(async (command: string, args?: unknown) => {
  switch (command) {
    case 'get_meeting_detection_settings': return settings;
    case 'set_meeting_detection_settings':
      await writeDetection();
      settings = (args as { settings: typeof fixture }).settings;
      return;
    case 'get_voice_profiles_enabled':
    case 'get_whisper_strict_silence':
    case 'get_parakeet_gpu_enabled': return false;
    default: throw new Error(`Unexpected command: ${command}`);
  }
});
const success = mock((_title: string, _options: { description: string }) => {});
const error = mock((_title: string, _options: { description: string }) => {});
mock.module('@tauri-apps/api/core', () => ({ invoke }));
mock.module('sonner', () => ({ toast: { success, error } }));
mock.module('@/hooks/usePlatform', () => ({ usePlatform: () => 'windows' }));
mock.module('@/components/ui/switch', () => ({
  Switch: ({ checked, onCheckedChange, ...props }: React.ComponentProps<'button'> & {
    checked: boolean; onCheckedChange: (value: boolean) => void;
  }) => <button {...props} role="switch" aria-checked={checked} onClick={() => onCheckedChange(!checked)} />,
}));
const { MeetingDetectionSettings } = await import('../../src/components/MeetingDetectionSettings');
const { LabsSettings } = await import('../../src/components/LabsSettings');

beforeEach(() => {
  settings = { ...fixture };
  writeDetection = async () => {};
  invoke.mockClear();
  success.mockClear();
  error.mockClear();
});

test('localized detection keeps browser executables, ignored-app draft, interval and notification values', async () => {
  const { root, text, change, view } = renderLocalized(<MeetingDetectionSettings />);
  await act(async () => {});
  const ignored = root.findByProps({ id: 'detection-ignored-apps' });
  const interval = root.findByProps({ id: 'detection-interval' });
  const draft = 'obs64,  meet-tool.exe, , firefox.exe';
  act(() => ignored.props.onChange({ target: { value: draft } }));
  act(() => interval.props.onChange({ target: { value: '2' } }));
  change('zh-CN');
  expect(text()).toContain('仅使用摄像头的通话需手动开始录制');
  expect(text()).toContain('麦克风测试或其他浏览器标签页也可能触发录制');
  expect(text()).toContain('手动开始的录制由你决定何时停止');
  expect(text()).toContain('chrome.exe, msedge.exe, firefox.exe');
  expect(text()).toContain('Teams.exe, Zoom.exe');
  expect(text()).toContain('用英文逗号分隔');
  change('en');
  change('zh-CN');
  expect(ignored.props.value).toBe(draft);
  expect(interval.props.value).toBe(2);
  expect(view.storage.setItem).not.toHaveBeenCalled();
  expect(invoke.mock.calls).toEqual([['get_meeting_detection_settings']]);
  await act(async () => interval.props.onBlur());
  await act(async () => ignored.props.onBlur());
  await act(async () => root.findByProps({ role: 'switch', id: 'detection-notify' }).props.onClick());
  expect(settings).toEqual({ ...fixture, interval_secs: 3, ignored_apps: ['obs64', 'meet-tool.exe', 'firefox.exe'], notify: false });
  expect(loadLabsPreferences().meetingAutomation).toBe(false);
});

test('Labs keeps its explicit automation opt-in and reuses the pending native setting across switches', async () => {
  settings = { ...fixture, enabled: false };
  const { root, text, change, view } = renderLocalized(<LabsSettings />);
  await act(async () => {});
  const control = (label: string) => root.findByProps({ role: 'switch', 'aria-label': label });
  change('zh-CN');
  expect(text()).toContain('麦克风测试或其他浏览器标签页也可能触发录制');
  expect(text()).toContain('只有以此方式开始的录制才会自动停止并保存');
  expect(text()).toContain('非常轻的说话声可能会被跳过');
  expect(text()).toContain('如果 GPU 无法加载');
  expect(control('会议自动化').props['aria-checked']).toBe(false);
  expect(invoke.mock.calls.map(([name]) => name)).toEqual([
    'get_whisper_strict_silence', 'get_voice_profiles_enabled', 'get_parakeet_gpu_enabled',
  ]);
  expect(view.storage.setItem).not.toHaveBeenCalled();
  const gate = Promise.withResolvers<void>();
  writeDetection = () => gate.promise;
  await act(async () => control('会议自动化').props.onClick());
  change('en');
  expect(control('Meeting automation').props.disabled).toBe(true);
  change('zh-CN');
  expect(loadLabsPreferences().meetingAutomation).toBe(false);
  expect(invoke.mock.calls.slice(3)).toEqual([
    ['get_meeting_detection_settings'],
    ['set_meeting_detection_settings', { settings: fixture }],
  ]);
  await act(async () => gate.resolve());
  expect(loadLabsPreferences().meetingAutomation).toBe(true);
  expect(control('会议自动化').props['aria-checked']).toBe(true);
  expect(success.mock.calls).toEqual([['会议自动化已开启', { description: '会议检测也会同时开启，因此通话可以自动开始录制。' }]]);
  expect(error).not.toHaveBeenCalled();
});
