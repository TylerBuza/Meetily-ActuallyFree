import React from 'react';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { I18nProvider, LOCALE_STORAGE_KEY } from '../../src/i18n';
import { installWindow } from '../i18n/window';

let disk = false;
let cached = false;
let readFails = false;
let saveFails = false;
const save = mock(async () => { if (saveFails) throw new Error('disk unavailable'); disk = cached; });
const set = mock(async (_key: string, value: boolean) => { cached = value; });
const get = mock(async () => { if (readFails) throw new Error('read unavailable'); return cached; });
mock.module('@tauri-apps/plugin-store', () => ({ load: async () => ({
  get, set, save,
}) }));
const DialogContent = ({ children }: any) => <div>{children}</div>;
mock.module('@/components/ui/dialog', () => ({
  Dialog: ({ open, children }: any) => open ? <div>{children}</div> : null,
  DialogContent,
  DialogHeader: ({ children }: any) => <div>{children}</div>,
  DialogTitle: ({ children }: any) => <h2>{children}</h2>,
  DialogDescription: ({ children }: any) => <p>{children}</p>,
}));
mock.module('@/components/ui/checkbox', () => ({ Checkbox: (props: any) => <input {...props} type="checkbox" /> }));
const { RecordingNotice } = await import('../../src/components/RecordingNotice');
const acknowledged = mock(() => {});
let root: ReactTestRenderer;
const boot = async () => {
  cached = disk;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout, clearTimeout } });
  await act(async () => { root = create(<RecordingNotice onAcknowledged={acknowledged} />); });
};
const acknowledgeButton = () => root.root.findAllByType('button').find(node => node.props['aria-label'])!;
const click = async () => { await act(async () => acknowledgeButton().props.onClick()); };
const remember = async () => { await act(async () => root.root.findByType('input').props.onCheckedChange(true)); };
beforeEach(() => { disk = false; cached = false; readFails = false; saveFails = false; get.mockClear(); save.mockClear(); set.mockClear(); acknowledged.mockClear(); });
afterEach(async () => { await act(async () => root?.unmount()); });

test('dismissal lasts for the shell session but the notice returns on next launch', async () => {
  await boot();
  expect(root.root.findByType('input').props.checked).toBe(false);
  await click();
  expect(acknowledged).toHaveBeenCalledTimes(1);
  expect(save).not.toHaveBeenCalled();
  await act(async () => root.update(<RecordingNotice onAcknowledged={acknowledged} />));
  expect(root.toJSON()).toBeNull();
  await act(async () => root.unmount());
  await boot();
  expect(acknowledgeButton().children).toEqual(['I understand']);
});

test('permanent acknowledgement is saved and suppresses the next launch notice', async () => {
  await boot();
  await remember();
  expect(save).not.toHaveBeenCalled();
  await click();
  expect(disk).toBe(true);
  await act(async () => root.unmount());
  await boot();
  expect(root.toJSON()).toBeNull();
  expect(acknowledged).toHaveBeenCalledTimes(2);
});

test('a failed permanent save stays visible and allows session-only dismissal', async () => {
  await boot();
  await remember();
  saveFails = true;
  await click();
  expect(root.root.findByProps({ role: 'alert' })).toBeDefined();
  expect(acknowledged).not.toHaveBeenCalled();
  expect(cached).toBe(false);
  expect(disk).toBe(false);
  await act(async () => root.root.findByType('input').props.onCheckedChange(false));
  await click();
  expect(acknowledged).toHaveBeenCalledTimes(1);
});

test('an unreadable preference still shows a dismissible notice', async () => {
  readFails = true;
  await boot();
  await click();
  expect(acknowledged).toHaveBeenCalledTimes(1);
});

test('switching languages inside the blocking notice never acknowledges, reloads or resets consent', async () => {
  const { values } = installWindow();
  const choose = (lang: string) => act(() => root.root.findByProps({ role: 'radio', lang }).props.onClick());
  await act(async () => {
    root = create(<I18nProvider><RecordingNotice onAcknowledged={acknowledged} /></I18nProvider>);
  });
  const content = root.root.findByType(DialogContent).props;
  expect(content.showCloseButton).toBe(false);
  const preventDefault = mock(() => {});
  content.onEscapeKeyDown({ preventDefault });
  content.onInteractOutside({ preventDefault });
  expect(preventDefault).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(root.toJSON())).toContain('Meetily does not notify participants or obtain their consent for you.');
  choose('zh-CN');
  expect(values.get(LOCALE_STORAGE_KEY)).toBe('zh-CN');
  const chinese = JSON.stringify(root.toJSON());
  expect(chinese).toContain('开始录制前，请告知所有参与者');
  expect(chinese).toContain('取得适用法律要求的任何同意');
  expect(chinese).toContain('适用于你和参与者的法律及工作场所政策');
  expect(chinese).toContain('Meetily 不会替你通知参与者或征得其同意。');
  expect(acknowledgeButton().props['aria-label']).toBe('确认录制提示');
  expect(root.root.findByType('input').props.checked).toBe(false);
  await remember();
  choose('en');
  expect(root.root.findByType('input').props.checked).toBe(true);
  expect(set).not.toHaveBeenCalled();
  expect(acknowledged).not.toHaveBeenCalled();
  saveFails = true;
  await click();
  expect(cached).toBe(false);
  choose('ja');
  const japanese = JSON.stringify(root.toJSON());
  expect(japanese).toContain('関係者全員に録音することを伝え');
  expect(japanese).toContain('法律で必要な同意を得てください');
  expect(japanese).toContain('同意を得たりすることはありません');
  expect(acknowledgeButton().props['aria-label']).toBe('録音の注意事項を確認する');
  expect(root.root.findByProps({ role: 'alert' }).children[0]).toContain('今回のみ続行');
  expect(root.root.findByType('input').props.checked).toBe(true);
  choose('zh-CN');
  expect(root.root.findByProps({ role: 'alert' }).children[0]).toContain('仅在本次使用中继续');
  expect(get).toHaveBeenCalledTimes(1);
  expect(acknowledged).not.toHaveBeenCalled();
  await act(async () => root.root.findByType('input').props.onCheckedChange(false));
  await click();
  expect(acknowledged).toHaveBeenCalledTimes(1);
  expect(disk).toBe(false);
});
