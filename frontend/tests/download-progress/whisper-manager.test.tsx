import React from 'react';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

const listeners = new Map<string, (event: { payload: any }) => void>();
const selected = mock(() => {});
const succeeded = mock(() => {});
const failed = mock(() => {});
const cancelled = mock(() => {});
let registering: Promise<void> | undefined;
let models: object[];
let commands: string[];
mock.module('sonner', () => ({ toast: { success: succeeded, error: failed, info: cancelled } }));
mock.module('@tauri-apps/api/event', () => ({ listen: async (name: string, callback: any) => {
  listeners.set(name, callback);
  await registering;
  return () => listeners.delete(name);
} }));
mock.module('@tauri-apps/api/core', () => ({ invoke: async (command: string) => {
  commands.push(command);
  if (command === 'whisper_get_available_models' || command === 'parakeet_get_available_models') return models;
  if (command === 'whisper_init' || command === 'parakeet_init' || command === 'api_save_transcript_config' || command === 'whisper_cancel_download') return;
  throw new Error(command);
} }));
const { ModelManager } = await import('../../src/components/WhisperModelManager');
const { ParakeetModelManager } = await import('../../src/components/ParakeetModelManager');
let root: ReactTestRenderer;
beforeEach(() => {
  commands = []; models = []; registering = undefined;
  selected.mockClear(); succeeded.mockClear(); failed.mockClear(); cancelled.mockClear();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null, setItem: () => {} } });
});
afterEach(async () => { await act(async () => root?.unmount()); listeners.clear(); });

test('optional native completion does not let another Whisper manager change live selection', async () => {
  await act(async () => { root = create(<ModelManager autoSave onModelSelect={selected} />); });
  await act(async () => listeners.get('model-download-complete')!({ payload: { modelName: 'large-v3-turbo-q5_0', postCallManaged: true } }));
  expect(selected).not.toHaveBeenCalled();
  expect(commands).not.toContain('api_save_transcript_config');
  expect(succeeded).not.toHaveBeenCalled();
});

test('ordinary manual download completion retains its selection behavior', async () => {
  await act(async () => { root = create(<ModelManager autoSave onModelSelect={selected} />); });
  await act(async () => listeners.get('model-download-complete')!({ payload: { modelName: 'tiny' } }));
  expect(selected).toHaveBeenCalledWith('tiny');
  expect(commands).toContain('api_save_transcript_config');
});

test('late listener registration cannot select a model after navigating away', async () => {
  let finish!: () => void;
  registering = new Promise<void>(resolve => { finish = resolve; });
  await act(async () => {
    root = create(<>
      <ModelManager autoSave onModelSelect={selected} />
      <ParakeetModelManager autoSave onModelSelect={selected} />
    </>);
  });
  await act(async () => root.unmount());
  for (const event of ['model-download-complete', 'parakeet-model-download-complete']) {
    listeners.get(event)!({ payload: { modelName: 'fixture' } });
  }
  await act(async () => finish());
  expect(listeners.size).toBe(0);
  expect(selected).not.toHaveBeenCalled();
  expect(commands).not.toContain('api_save_transcript_config');
  expect(succeeded).not.toHaveBeenCalled();
});

test('discovery restores current progress, and late worker cancellation does not show a failure', async () => {
  models = [{ name: 'small', size_mb: 466, status: { Downloading: { progress: 38 } } }];
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => '["small"]' } });
  await act(async () => { root = create(<ModelManager onModelSelect={selected} />); });
  const progress = root.root.find(node => node.type === 'div' && node.props.role === 'progressbar');
  expect(progress.props['aria-valuenow']).toBe(38);
  const cancel = root.root.find(node => node.type === 'button' && node.props['aria-label'] === 'Cancel Small download');
  await act(async () => cancel.props.onClick());
  await act(async () => listeners.get('model-download-error')!({ payload: { modelName: 'small', error: 'Download cancelled by user' } }));
  expect(cancel.props['aria-label']).toBe('Download Small');
  expect(cancelled).toHaveBeenCalledTimes(1);
  expect(failed).not.toHaveBeenCalled();
  expect(selected).not.toHaveBeenCalled();
});
