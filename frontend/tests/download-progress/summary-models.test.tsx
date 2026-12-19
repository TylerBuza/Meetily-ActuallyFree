import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

const model = (name: string, type: string, progress?: number) => ({
  name, display_name: name, status: { type, progress }, size_mb: 1019, context_size: 4096, description: 'Local model',
});
let models: ReturnType<typeof model>[];
let emit: (event: { payload: object }) => void;
let view: ReactTestRenderer;
const selected = mock((_name: string) => {});
const unlisten = mock(() => {});
const invoke = mock(async (command: string, _args?: object) => {
  if (command === 'builtin_ai_list_models') return models;
});
const success = mock(() => {});
const error = mock(() => {});
mock.module('sonner', () => ({ toast: { error, success } }));
mock.module('@tauri-apps/api/core', () => ({ invoke }));
mock.module('@tauri-apps/api/event', () => ({
  listen: async (name: string, handler: typeof emit) => {
    expect(name).toBe('builtin-ai-download-progress');
    emit = handler;
    return unlisten;
  },
}));
const { BuiltInModelManager } = await import('@/components/BuiltInModelManager');
const render = (name: string) => <BuiltInModelManager selectedModel={name} onModelSelect={selected} />;
const find = (label: string) => view.root.findAllByType('button').find(node => node.props['aria-label'] === label);
const click = (label: string) => act(async () => { await find(label)!.props.onClick(); });
const update = (payload: object) => act(async () => { emit({ payload }); });

beforeEach(async () => {
  selected.mockClear();
  success.mockClear();
  error.mockClear();
  unlisten.mockClear();
  invoke.mockClear();
  models = [
    model('Small', 'available'), model('Large', 'available'), model('Draft', 'incomplete'),
    model('Broken', 'corrupted'), model('Restored', 'downloading', 17),
  ];
  await act(async () => { view = create(render('Small')); });
});
afterEach(async () => {
  await act(async () => view.unmount());
  expect(unlisten).toHaveBeenCalledTimes(1);
});

test('selection and deletion are separate, and the selected built-in model stays protected', async () => {
  expect(find('Delete Small')).toBeUndefined();
  expect(find('Select Small')!.props['aria-pressed']).toBe(true);
  const button = find('Select Large');
  await click('Select Large');
  expect(selected).toHaveBeenCalledWith('Large');
  await act(async () => view.update(render('Large')));
  expect(find('Select Large')).toBe(button);
  expect(find('Delete Large')).toBeUndefined();
  await click('Delete Small');
  expect(invoke).toHaveBeenCalledWith('builtin_ai_delete_model', { modelName: 'Small' });
  expect(selected).toHaveBeenCalledTimes(1);
});

test('a partial model can resume, cancel and retry without an early switch or duplicate result toast', async () => {
  const button = find('Resume Draft');
  await click('Resume Draft');
  expect(invoke).toHaveBeenCalledWith('builtin_ai_download_model', { modelName: 'Draft' });
  await update({ model: 'Draft', status: 'downloading', progress: 100, downloaded_mb: 123, total_mb: 123 });
  expect(find('Cancel Draft download')).toBe(button);
  expect(JSON.stringify(view.toJSON())).toContain('123.0 / 123.0 MiB');
  expect(find('Select Draft')).toBeUndefined();
  await click('Cancel Draft download');
  expect(invoke).toHaveBeenCalledWith('builtin_ai_cancel_download', { modelName: 'Draft' });
  await update({ model: 'Draft', status: 'cancelled', progress: 0 });
  expect(find('Resume Draft')).toBe(button);
  await click('Resume Draft');
  await update({ model: 'Draft', status: 'error', progress: 0 });
  await click('Retry Draft');
  models = [...models.filter(m => m.name !== 'Draft'), model('Draft', 'available')];
  await update({ model: 'Draft', status: 'completed', progress: 100 });
  expect(find('Select Draft')!.props['aria-pressed']).toBe(false);
  expect(selected).not.toHaveBeenCalled();
  expect(success).not.toHaveBeenCalled();
  expect(error).not.toHaveBeenCalled();
});

test('remounted native transfers remain cancellable, while corrupted files have independent recovery actions', async () => {
  const progress = view.root.find(node => node.type === 'div' && node.props.role === 'progressbar');
  expect(progress.props['aria-valuenow']).toBe(17);
  expect(progress.props['aria-label']).toBe('Downloading Restored');
  await click('Cancel Restored download');
  expect(invoke).toHaveBeenCalledWith('builtin_ai_cancel_download', { modelName: 'Restored' });
  expect(find('Re-download Broken')).toBeDefined();
  await click('Delete Broken');
  expect(invoke).toHaveBeenCalledWith('builtin_ai_delete_model', { modelName: 'Broken' });
  expect(selected).not.toHaveBeenCalled();
});
