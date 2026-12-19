import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { emit } from '@tauri-apps/api/event';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { AutoExportSettings } from '../../src/components/AutoExportSettings';
import { AUTO_EXPORT_CHANGED, type AutoExportSettings as Settings } from '../../src/lib/auto-export';

let tree: ReactTestRenderer;
let saved: Settings;
let selected: { id: string; folder: string } | null;
let reject: string | undefined;
let changes: unknown[];
let retries: number;
let claims: unknown[];
let queue: unknown[];
let saving: Promise<void> | undefined;

beforeEach(() => {
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: Object.assign(new EventTarget(), { crypto: globalThis.crypto }),
  });
  reject = undefined;
  selected = null;
  changes = [];
  retries = 0;
  claims = [];
  queue = [];
  saving = undefined;
  saved = {
    version: 0, enabled: false, folder: null, format: 'markdown', pattern: '{date} {time} {title}',
    pending: 0, failed: 0, failure: null, failedMeeting: null, failedFile: null,
  };
  mockIPC((cmd, args) => {
    if (cmd === reject) throw new Error('private address');
    if (cmd === 'api_next_auto_export') {
      claims.push(args);
      return queue.shift() ?? { state: 'idle' };
    }
    if (cmd === 'api_get_auto_export') return { ...saved };
    if (cmd === 'api_select_auto_export_folder') return selected;
    if (cmd === 'api_retry_auto_exports') {
      retries++;
      saved = { ...saved, failed: 0, pending: 1 };
      return;
    }
    if (cmd !== 'api_save_auto_export') throw new Error(cmd);
    const { change } = args as { change: Partial<Settings> & { enabled: boolean; selection?: string } };
    changes.push(change);
    if (change.enabled && saving) return saving;
    saved = {
      ...saved, version: saved.version + 1, enabled: change.enabled,
      folder: !change.enabled ? null : change.selection ? selected!.folder : saved.folder,
      pattern: change.pattern ?? saved.pattern, format: change.format ?? saved.format,
      pending: 0, failed: 0,
    };
  }, { shouldMockEvents: true });
});

afterEach(async () => {
  await act(async () => { tree.unmount(); });
  clearMocks();
  Reflect.deleteProperty(globalThis, 'window');
});

const mount = () => act(async () => { tree = create(<AutoExportSettings />); });
const content = () => JSON.stringify(tree.toJSON());
const input = () => tree.root.findByType('input').props;
const button = (label: string) => {
  const node = tree.root.findAllByType('button').find(item => item.children.includes(label));
  if (!node) throw new Error(`Missing ${label}`);
  return node.props;
};
const click = (label: string) => act(async () => {
  expect(button(label).disabled).toBeFalsy();
  await button(label).onClick();
});
const edit = (value: string) => act(() => { input().onChange({ target: { value } }); });
const refresh = () => act(async () => { await emit(AUTO_EXPORT_CHANGED); });

test('choosing a folder, cancelling and editing settings require explicit consent before any save', async () => {
  await mount();
  const enable = 'Turn on automatic export';
  expect(button(enable).disabled).toBe(true);
  expect(content()).toContain('unencrypted');
  await click('Choose folder');
  expect(button(enable).disabled).toBe(true);
  selected = { id: 'picker-token', folder: 'C:/synthetic/export' };
  await click('Choose folder');
  expect(content()).toContain(selected.folder);
  for (const pattern of ['', '../escape', 'D:\\path', '{date}{date}', '{ext}', '漢'.repeat(33)]) {
    edit(pattern);
    expect(input()['aria-invalid']).toBe(true);
    expect(button(enable).disabled).toBe(true);
  }
  edit('Notes {date} {time} {title} Final');
  const select = tree.root.findByType('select');
  expect(select.findAllByType('option').map(option => option.props.value))
    .toEqual(['markdown', 'pdf', 'docx', 'txt', 'json']);
  act(() => { select.props.onChange({ target: { value: 'docx' } }); });
  expect(content()).toContain('Notes 2026-09-14 14-30-00 Design review Final~1a2b3c4d5e6f.docx');
  expect(changes).toEqual([]);
  await click(enable);
  expect(changes).toEqual([{
    version: 0, enabled: true, selection: 'picker-token', format: 'docx', pattern: 'Notes {date} {time} {title} Final',
  }]);
  expect(button('Save changes').disabled).toBe(true);
  edit('Invalid / filename');
  await click('Turn off');
  expect(changes.at(-1)).toEqual({ version: 1, enabled: false });
  expect(content()).toContain('No folder selected');
});

test('status events keep an unsaved draft, identify conflicts, and retry only on request', async () => {
  saved = { ...saved, enabled: true, folder: 'C:/synthetic' };
  await mount();
  edit('Custom {date}');
  saved = { ...saved, failed: 1, failure: 'conflict', failedFile: 'my-export.md', failedMeeting: 'Meeting' };
  await refresh();
  expect(input().value).toBe('Custom {date}');
  expect(content()).toContain('my-export.md');
  expect(content()).toContain('Move it aside');
  expect(button('Retry exports').disabled).toBe(true);
  expect(retries).toBe(0);
  edit(saved.pattern);
  await click('Retry exports');
  expect(retries).toBe(1);
  expect(content()).toContain('1 pending');
  saved = { ...saved, pending: 0 };
  await refresh();
  expect(content()).toContain('No pending exports');
  selected = { id: 'replacement', folder: 'C:/new' };
  await click('Change folder');
  expect(content()).toContain('Until you save:');
  selected = null;
  await click('Change folder');
  expect(content()).toContain('C:/new');
  await click('Discard changes');
  expect(content()).not.toContain('C:/new');
  expect(content()).toContain('C:/synthetic');
  expect(button('Save changes').disabled).toBe(true);
  expect(changes).toEqual([]);
});

test('unverified settings and failed disable are visible and never report a successful switch', async () => {
  saved = { ...saved, enabled: true, folder: 'C:/chosen' };
  reject = 'api_get_auto_export';
  await mount();
  expect(content()).toContain('Could not verify');
  expect(content()).not.toContain('Turn on automatic export');
  reject = 'api_save_auto_export';
  await click('Reload settings');
  await click('Turn off');
  expect(content()).toContain('It may still be on');
  expect(content()).not.toContain('private address');
  expect(saved.enabled).toBe(true);
  expect(changes).toEqual([]);
  reject = undefined;
  await click('Turn off');
  expect(saved.enabled).toBe(false);
  expect(content()).not.toContain('It may still be on');
});

test('Turn off remains available during a folder probe and ignores its late rejection', async () => {
  saved = { ...saved, enabled: true, folder: 'C:/original' };
  selected = { id: 'second', folder: 'C:/slow' };
  await mount();
  expect(content()).toContain('A write already in progress can still finish');
  await click('Change folder');
  let rejectSave!: () => void;
  saving = new Promise((_, reject) => { rejectSave = () => reject('selection'); });
  let reply!: Promise<void>;
  await act(async () => { reply = button('Save changes').onClick(); });
  expect(button('Save changes').disabled).toBe(true);
  await click('Turn off');
  expect(saved.enabled).toBe(false);
  await act(async () => { rejectSave(); await reply; });
  expect(changes).toHaveLength(2);
  expect(changes[1]).toEqual({ enabled: false, version: 0 });
  expect(content()).toContain('No folder selected');
  expect(content()).not.toContain('Could not save changes');
});

test('the main listener drains on native saves, offers recovery and stops on unmount', async () => {
  const routes: string[] = [];
  const router = { push: (href: string) => routes.push(href) };
  const notices: Array<{ description: string; action: { onClick: () => void } }> = [];
  mock.module('next/navigation', () => ({ useRouter: () => router }));
  mock.module('sonner', () => ({ toast: { error: (_message: string, options: typeof notices[number]) => notices.push(options) } }));
  const { AutoExportWorker } = await import('../../src/components/AutoExportWorker');
  await act(async () => { tree = create(<AutoExportWorker />); });
  expect(claims).toEqual([{ recover: true }]);
  queue.push({ state: 'failed', reason: 'write' });
  await refresh();
  expect(claims).toEqual([{ recover: true }, { recover: false }, { recover: false }]);
  expect(notices).toHaveLength(1);
  expect(notices[0].description).toContain('write access');
  notices[0].action.onClick();
  expect(routes).toEqual(['/settings?section=general#auto-export']);
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(claims.at(-1)).toEqual({ recover: true });
  await act(async () => { tree.unmount(); });
  window.dispatchEvent(new Event('focus'));
  expect(claims).toHaveLength(4);
});
