import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { MeetingAccessSettings } from '../../src/components/MeetingAccessSettings';
import { I18nProvider, LOCALE_STORAGE_KEY, type Locale } from '../../src/i18n';

const alpha = { id: 'a', revision: 'a1', title: 'Planning', createdAt: '2026-05-01T12:00:00Z' };
const beta = { id: 'b', revision: 'b2', title: 'Roadmap', createdAt: '2026-04-01T12:00:00Z' };
const secret = 'SYNTHETIC_ONE_TIME_SETUP';
const config = JSON.stringify({ mcpServers: { meetily: { args: ['--mcp-stdio'], env: { MEETILY_MCP_TOKEN: secret } } } });
type Approval = {
  minutes: number; acknowledged: boolean; reviewRevision: string;
  meetings: { id: string; revision: string; transcript: boolean; speakers: boolean }[];
};
type Status = { expired: boolean; expiresAt: number; meetings: (typeof alpha & { transcript: boolean; speakers: boolean })[] };
let root: ReactTestRenderer;
let status: Status | null;
let list: (query: string, offset: number) => Promise<{ meetings: typeof alpha[]; nextOffset: number | null }>;
let loseReply: boolean;
let changed: boolean;
let appImage: boolean;
let captureReview: () => Promise<string>;
let unavailable: boolean;
let revokeFails: boolean;
let copy: (value: string) => Promise<void>;
const calls: string[] = [];
const reviews: Approval['meetings'][] = [];
const approvals: Approval[] = [];
const clipboard: string[] = [];
const timers = new Map<number, { fire: () => void; ms: number }>();

beforeEach(() => {
  let id = 0;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), {
    setTimeout(fire: () => void, ms: number) { timers.set(++id, { fire, ms }); return id; },
    clearTimeout(timer: number) { timers.delete(timer); },
  }) });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true, value: { clipboard: { writeText: (value: string) => copy(value) } },
  });
  status = null;
  clipboard.length = calls.length = reviews.length = approvals.length = 0;
  timers.clear();
  unavailable = revokeFails = loseReply = changed = appImage = false;
  captureReview = async () => String(reviews.length).repeat(64);
  copy = async value => { clipboard.push(value); };
  list = async (_query, offset) => ({ meetings: [offset === 0 ? alpha : beta], nextOffset: offset === 0 ? 20 : null });
  mockIPC(async (command, args) => {
    calls.push(command);
    if (command === 'mcp_access_status') {
      if (unavailable) throw new Error(secret);
      return { status, appImage };
    }
    if (command === 'mcp_access_meetings') {
      const { query, offset } = args as { query: string; offset: number };
      return list(query, offset);
    }
    if (command === 'mcp_access_review') {
      reviews.push((args as { meetings: Approval['meetings'] }).meetings);
      return captureReview();
    }
    if (command === 'mcp_access_approve') {
      const { approval } = args as { approval: Approval };
      approvals.push(approval);
      if (changed) throw 'changed';
      status = {
        expired: false, expiresAt: Math.floor(Date.now() / 1000) + 60 * approval.minutes,
        meetings: approval.meetings.map(fields => ({ ...(fields.id === 'a' ? alpha : beta), ...fields })),
      };
      if (loseReply) throw new Error(secret);
      return { status, config };
    }
    if (command === 'mcp_access_revoke') {
      if (revokeFails) throw new Error(secret);
      status = null;
      return;
    }
    throw new Error(`Unexpected IPC: ${command}`);
  });
  root = create(<></>);
});

afterEach(async () => {
  setSystemTime();
  await act(async () => { root.unmount(); });
  expect(timers.size).toBe(0);
  clearMocks();
  Reflect.deleteProperty(globalThis, 'window');
  Reflect.deleteProperty(globalThis, 'navigator');
});

const mount = () => act(async () => root.update(<MeetingAccessSettings />));
const leave = () => act(async () => root.update(<></>));
function text(node: ReactTestInstance): string {
  return node.children.map(child => typeof child === 'string' ? child : text(child)).join('');
}
const button = (label: string) => root.root.findAllByType('button').find(node => text(node).startsWith(label));
async function click(label: string) {
  const node = button(label);
  expect(node).toBeDefined();
  expect(!!node!.props.disabled).toBe(false);
  await act(async () => node!.props.onClick());
}
const boxes = () => root.root.findAllByType('input').filter(node => node.props.type === 'checkbox');
async function toggle(index = 0) {
  const box = boxes()[index];
  expect(!!box.props.disabled).toBe(false);
  await act(async () => box.props.onChange({ target: { checked: !box.props.checked } }));
}
async function review() {
  await mount();
  await click('Select meetings');
  await toggle();
  await click('Review access');
}
async function grant() {
  await review();
  await toggle();
  await click('Allow access');
}
const fire = (ms: number) => act(async () => {
  for (const [id, timer] of [...timers]) {
    if (timer.ms <= ms) {
      timers.delete(id);
      timer.fire();
    }
  }
});

test('off by default; cancelling a reviewed selection creates no permission or clipboard copy', async () => {
  await mount();
  expect(calls).toEqual(['mcp_access_status']);
  expect(text(root.root)).toContain('access is off');
  expect(text(root.root)).toContain('cloud model');
  await click('Select meetings');
  expect(button('Review access')!.props.disabled).toBe(true);
  await toggle();
  expect(boxes().map(node => node.props.checked)).toEqual([true, false, false]);
  expect(boxes()[2].props.disabled).toBe(true);
  await click('Review access');
  expect(text(root.root)).toContain('Title, date and time only');
  expect(text(root.root)).toContain('quitting Meetily');
  expect(text(root.root)).toContain('leave my device');
  expect(button('Allow access')!.props.disabled).toBe(true);
  await click('Cancel');
  expect(approvals).toHaveLength(0);
  expect(clipboard).toHaveLength(0);
  expect(text(root.root)).toContain('access is off');
});

test('pages retain per-meeting scope; editing duration or going back requires new consent', async () => {
  await mount();
  await click('Select meetings');
  await toggle();
  await toggle(1);
  await toggle(2);
  await toggle(1);
  expect(boxes()[2].props.checked).toBe(false);
  await toggle(1);
  await toggle(2);
  await click('Next');
  await toggle();
  await click('Previous');
  expect(boxes().map(node => node.props.checked)).toEqual([true, true, true]);
  await click('Review access');
  expect(text(root.root)).toContain('including speaker labels');
  expect(text(root.root)).toContain('Title, date and time only');
  await toggle();
  await click('Back');
  await click('Review access');
  expect(boxes()[0].props.checked).toBe(false);
  await toggle();
  await act(async () => root.root.findByType('select').props.onChange({ target: { value: '60' } }));
  expect(button('Allow access')!.props.disabled).toBe(true);
  await toggle();
  await click('Allow access');
  expect(approvals).toEqual([{ minutes: 60, acknowledged: true, reviewRevision: '2'.repeat(64), meetings: [
    { id: 'a', revision: 'a1', transcript: true, speakers: true },
    { id: 'b', revision: 'b2', transcript: false, speakers: false },
  ] }]);
  expect(reviews).toEqual([approvals[0].meetings, approvals[0].meetings]);
  expect(clipboard).toHaveLength(0);
  expect(JSON.stringify(root.toJSON())).not.toContain(secret);
  expect(text(root.root)).toContain('On until');
  expect(text(root.root)).toContain('Clipboard history');
  await click('Copy private JSON');
  expect(clipboard).toEqual([config]);
  expect(button('Copy private JSON')).toBeUndefined();
  await click('Disable and revoke');
  expect(status).toBeNull();
  expect(text(root.root)).toContain('access is off');
});

test('leaving the panel discards the setup JSON; active permission stays visible and revocable', async () => {
  await grant();
  expect(button('Copy private JSON')).toBeDefined();
  await leave();
  await mount();
  expect(button('Copy private JSON')).toBeUndefined();
  expect(text(root.root)).toContain('Planning');
  await click('Disable and revoke');
  expect(clipboard).toHaveLength(0);
});

test('a failed copy is safe to retry; the setup window ends before the grant expires', async () => {
  copy = async () => { throw new Error(secret); };
  await grant();
  await click('Copy private JSON');
  expect(text(root.root)).toContain('Could not copy');
  expect(JSON.stringify(root.toJSON())).not.toContain(secret);
  expect(button('Copy private JSON')).toBeDefined();
  await fire(120_000);
  expect(button('Copy private JSON')).toBeUndefined();
  expect(text(root.root)).not.toContain('Could not copy');
  expect(button('Disable and revoke')).toBeDefined();
  await fire(900_000);
  expect(text(root.root)).toContain('Expired');
  await click('Clear expired access');
  expect(status).toBeNull();
});

test('lost approval reply reloads native state and never silently issues another credential', async () => {
  loseReply = true;
  await grant();
  expect(approvals).toHaveLength(1);
  expect(button('Copy private JSON')).toBeUndefined();
  expect(text(root.root)).toContain('On until');
  expect(text(root.root)).not.toContain(secret);
  await click('Disable and revoke');
  expect(status).toBeNull();
});

test('a changed transcript keeps choices but requires a fresh review and consent', async () => {
  await mount();
  await click('Select meetings');
  await toggle();
  await toggle(1);
  await toggle(2);
  await click('Review access');
  await act(async () => root.root.findByType('select').props.onChange({ target: { value: '60' } }));
  await toggle();
  changed = true;
  await click('Allow access');
  expect(status).toBeNull();
  expect(text(root.root)).toContain('changed');
  expect(boxes().map(node => node.props.checked)).toEqual([true, true, true]);
  expect(button('Allow access')).toBeUndefined();
  expect(button('Copy private JSON')).toBeUndefined();
  changed = false;
  await click('Review access');
  expect(root.root.findByType('select').props.value).toBe(60);
  expect(boxes()[0].props.checked).toBe(false);
  expect(button('Allow access')!.props.disabled).toBe(true);
  await toggle();
  await click('Allow access');
  expect(approvals).toHaveLength(2);
  expect(reviews).toEqual([approvals[0].meetings, approvals[0].meetings]);
  expect(approvals.map(item => item.reviewRevision)).toEqual(['1'.repeat(64), '2'.repeat(64)]);
  expect(button('Disable and revoke')).toBeDefined();
});

test('switching languages preserves the reviewed revision, consent and the one-time private JSON', async () => {
  const saved = new Map<string, string>();
  const store = { getItem: (key: string) => saved.get(key) ?? null };
  Object.assign(window, { localStorage: store });
  const change = (locale: Locale) => act(() => {
    saved.set(LOCALE_STORAGE_KEY, locale);
    window.dispatchEvent(Object.assign(new Event('storage'), {
      key: LOCALE_STORAGE_KEY, newValue: locale, storageArea: store,
    }));
  });
  await act(async () => root.update(<I18nProvider><MeetingAccessSettings /></I18nProvider>));
  await click('Select meetings');
  await toggle();
  await toggle(1);
  await toggle(2);
  await click('Review access');
  expect(button('Allow access')!.props.disabled).toBe(true);
  change('zh-CN');
  expect(boxes()[0].props.checked).toBe(false);
  expect(button('允许访问')!.props.disabled).toBe(true);
  expect(text(root.root)).toContain('标题、日期和时间、完整转写、录音时间戳和片段数量，包含说话人标签');
  expect(text(root.root)).toContain('助手可以保留副本并将其发送给 AI 服务商或其他工具');
  expect(text(root.root)).toContain('Planning');
  await act(async () => root.root.findByType('select').props.onChange({ target: { value: '60' } }));
  await toggle();
  change('en');
  change('zh-CN');
  expect(root.root.findByType('select').props.value).toBe(60);
  expect(boxes()[0].props.checked).toBe(true);
  expect(calls).toEqual(['mcp_access_status', 'mcp_access_meetings', 'mcp_access_review']);
  await click('允许访问');
  expect(approvals).toEqual([{ minutes: 60, acknowledged: true, reviewRevision: '1'.repeat(64), meetings: [
    { id: 'a', revision: 'a1', transcript: true, speakers: true },
  ] }]);
  expect(root.root.findAllByType('code').map(node => text(node))).toEqual(['mcpServers', 'meetily', 'mcpServers']);
  expect(text(root.root)).not.toContain(secret);
  copy = async () => { throw new Error(secret); };
  await click('复制私有 JSON');
  expect(text(root.root)).toContain('无法复制私有 JSON');
  const deadlines = [...timers.entries()];
  change('en');
  expect(text(root.root)).toContain('Could not copy the private JSON.');
  expect([...timers.entries()]).toEqual(deadlines);
  expect(text(root.root)).not.toContain(secret);
  copy = async value => { clipboard.push(value); };
  await click('Copy private JSON');
  expect(clipboard).toEqual([config]);
  change('zh-CN');
  expect(button('复制私有 JSON')).toBeUndefined();
  expect(text(root.root)).toContain('已复制一次');
  await click('关闭并撤销授权');
  expect(status).toBeNull();
});

test('failed and pending reviews never enable approval or display private errors', async () => {
  captureReview = async () => { throw new Error(secret); };
  await review();
  expect(text(root.root)).toContain('Could not read');
  expect(text(root.root)).not.toContain(secret);
  expect(boxes()[0].props.checked).toBe(true);
  expect(button('Allow access')).toBeUndefined();
  let finish!: () => void;
  captureReview = () => new Promise(resolve => { finish = () => resolve('c'.repeat(64)); });
  await click('Review access');
  expect(button('Review access')!.props.disabled).toBe(true);
  expect(button('Allow access')).toBeUndefined();
  await leave();
  await mount();
  await act(async () => finish());
  expect(text(root.root)).toContain('access is off');
  expect(approvals).toHaveLength(0);
});

test('AppImage warns before selection and still shows and revokes existing access', async () => {
  appImage = true;
  await mount();
  expect(text(root.root)).toContain('AppImage');
  expect(button('Select meetings')).toBeUndefined();
  expect(calls).toEqual(['mcp_access_status']);
  await leave();
  status = { expiresAt: Math.floor(Date.now() / 1000) + 900, expired: false,
    meetings: [{ ...alpha, transcript: true, speakers: false }] };
  await mount();
  expect(text(root.root)).toContain('Planning');
  expect(text(root.root)).toContain('AppImage');
  await click('Disable and revoke');
  expect(status).toBeNull();
  expect(button('Select meetings')).toBeUndefined();
  expect(calls).toEqual(['mcp_access_status', 'mcp_access_status', 'mcp_access_revoke']);
  expect(clipboard).toHaveLength(0);
});

test('failed status and revoke keep a clear warning and a working retry', async () => {
  unavailable = revokeFails = true;
  await mount();
  expect(text(root.root)).toContain('Could not check access');
  expect(button('Select meetings')).toBeUndefined();
  await click('Disable and revoke');
  expect(text(root.root)).toContain('may still be active');
  expect(text(root.root)).not.toContain(secret);
  unavailable = revokeFails = false;
  appImage = true;
  await click('Disable and revoke');
  expect(text(root.root)).toContain('access is off');
  expect(text(root.root)).toContain('AppImage');
  expect(button('Select meetings')).toBeUndefined();
});

test('a missing clipboard blocks new setup but never blocks revocation', async () => {
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
  await mount();
  expect(button('Select meetings')!.props.disabled).toBe(true);
  expect(text(root.root)).toContain('requires clipboard access');
  await leave();
  status = { expiresAt: Math.floor(Date.now() / 1000) + 900, expired: false, meetings: [] };
  await mount();
  await click('Disable and revoke');
  expect(status).toBeNull();
  expect(approvals).toHaveLength(0);
});

test('a suspended WebView timer cannot extend the two-minute setup window', async () => {
  await grant();
  setSystemTime(Date.now() + 120_001);
  await click('Copy private JSON');
  expect(clipboard).toHaveLength(0);
  expect(button('Copy private JSON')).toBeUndefined();
  expect(button('Disable and revoke')).toBeDefined();
});

test('a pending clipboard request cannot be repeated or restore setup after revoke', async () => {
  let finish!: () => void;
  copy = value => new Promise<void>(resolve => {
    clipboard.push(value);
    finish = resolve;
  });
  await grant();
  const write = button('Copy private JSON')!.props.onClick;
  await act(async () => { write(); write(); });
  expect(clipboard).toHaveLength(1);
  expect(button('Copy private JSON')!.props.disabled).toBe(true);
  await click('Disable and revoke');
  await act(async () => finish());
  expect(status).toBeNull();
  expect(text(root.root)).toContain('access is off');
  expect(text(root.root)).not.toContain('Copied once');
});

test('the picker caps consent at twenty meetings and removing one frees a slot', async () => {
  list = async () => ({
    meetings: Array.from({ length: 21 }, (_, i) => ({ ...alpha, id: `id-${i}`, title: `Meeting ${i}` })),
    nextOffset: null,
  });
  await mount();
  await click('Select meetings');
  for (let i = 0; i < 20; i++) await toggle(i * 3);
  expect(boxes().at(-1)!.props.disabled).toBe(true);
  await toggle(0);
  expect(boxes().at(-1)!.props.disabled).toBe(false);
  await click('Review access');
  expect(root.root.findAllByType('li')).toHaveLength(19);
  expect(approvals).toHaveLength(0);
});

test('a late title search cannot replace a newer page or broaden the approved list', async () => {
  let finish!: () => void;
  list = async query => query === '' ? new Promise(resolve => {
    finish = () => resolve({ meetings: [alpha], nextOffset: null });
  }) : { meetings: [beta], nextOffset: null };
  await mount();
  await click('Select meetings');
  await act(async () => root.root.findByType('input').props.onChange({ target: { value: 'Road' } }));
  await act(async () => root.root.findByType('form').props.onSubmit({ preventDefault() {} }));
  await act(async () => finish());
  expect(text(root.root)).toContain('Roadmap');
  expect(text(root.root)).not.toContain('Planning');
  await toggle();
  await click('Review access');
  await toggle();
  await click('Allow access');
  expect(approvals[0].meetings.map(m => m.id)).toEqual(['b']);
});
