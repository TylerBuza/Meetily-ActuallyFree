import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { expect, mock, test } from 'bun:test';

let poll!: () => void;
const events = new Map<string, (event: { payload: { muted: boolean } }) => void>();
const commands: [string, boolean][] = [];
let snapshot = Promise.resolve({ is_microphone_muted: false, is_system_audio_muted: false });
mock.module('@tauri-apps/api/core', () => ({
  invoke: async (command: string, args: { muted: boolean }) => {
    if (command === 'get_recording_state') {
      return { is_paused: false, active_duration: 1, ...await snapshot };
    }
    commands.push([command, args.muted]);
  },
}));
mock.module('@tauri-apps/api/event', () => ({
  listen: async (name: string, fn: (event: { payload: { muted: boolean } }) => void) => {
    events.set(name, fn);
    return () => events.delete(name);
  },
}));
mock.module('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({}) }));
mock.module('@/lib/app-theme', () => ({ useAppTheme: () => {} }));
mock.module('@/components/LiveAudioVisualizer', () => ({ LiveAudioVisualizer: () => null }));
const { default: MiniBarPage } = await import('../../src/app/minibar/page');

test('an older minibar poll cannot revert a mute event or invert the next toggle', async () => {
  Object.assign(globalThis, {
    window: {
      setInterval: (fn: () => void, ms: number) => { if (ms === 500) poll = fn; return 1; },
      clearInterval: () => {},
    },
    document: { documentElement: { classList: { add() {}, remove() {} } } },
  });
  let root!: ReactTestRenderer;
  await act(async () => { root = create(<MiniBarPage />); });
  const muteButtons = () => root.root.findAllByType('button').filter(b => 'aria-pressed' in b.props);
  try {
    let release!: () => void;
    snapshot = new Promise(resolve => {
      release = () => resolve({ is_microphone_muted: false, is_system_audio_muted: false });
    });
    poll();
    await act(async () => {
      events.get('microphone-mute-changed')!({ payload: { muted: true } });
      events.get('system-audio-mute-changed')!({ payload: { muted: true } });
    });
    expect(muteButtons().map(b => b.props['aria-pressed'])).toEqual([true, true]);
    await act(async () => release());
    for (const button of muteButtons()) await act(async () => button.props.onClick());
    expect(commands).toEqual([['set_microphone_muted', false], ['set_system_audio_muted', false]]);
    // A later, authoritative read must still be able to reconcile the UI.
    await act(async () => poll());
    expect(muteButtons().map(b => b.props['aria-pressed'])).toEqual([false, false]);
  } finally {
    act(() => root.unmount());
  }
});
