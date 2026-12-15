import React from 'react';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

let stored: 'unlimited' | { minutes: number };
let readFails = false;
let writeFails = false;
const saves: unknown[] = [];
mock.module('@tauri-apps/api/core', () => ({ invoke: async (command: string, args: any) => {
  if (command === 'api_get_summary_timeout') {
    if (readFails) throw new Error('read failed');
    return stored;
  }
  if (command === 'api_save_summary_timeout') {
    saves.push(args);
    if (writeFails) throw new Error('write failed');
    stored = args.timeout;
    return;
  }
  throw new Error(`unexpected ${command}`);
} }));
const { SummaryTimeoutSettings } = await import('../../src/components/SummaryTimeoutSettings');
let view: ReactTestRenderer;
const mount = async () => { await act(async () => { view = create(<SummaryTimeoutSettings />); }); };
const select = () => view.root.findByType('select').props;
const input = () => view.root.findByType('input').props;
const button = () => view.root.findByType('button').props;
const change = (value: string) => act(() => select().onChange({ target: { value } }));
const type = (value: string) => act(() => input().onChange({ target: { value } }));
const save = async () => { await act(async () => button().onClick()); };
const reopen = async () => {
  act(() => view.unmount());
  await mount();
};
beforeEach(() => {
  stored = { minutes: 5 };
  readFails = writeFails = false;
  saves.length = 0;
});
afterEach(() => act(() => view.unmount()));

test('default, custom and explicit No timeout persist independently of model settings', async () => {
  await mount();
  expect(select().value).toBe('default');
  expect(button().disabled).toBe(true);
  change('custom');
  type('45');
  await save();
  await reopen();
  expect(select().value).toBe('custom');
  expect(input().value).toBe('45');
  change('unlimited');
  const copy = JSON.stringify(view.toJSON());
  expect(copy).toContain('Provider and proxy limits still apply');
  expect(copy).toContain('Claude Code CLI');
  await save();
  await reopen();
  expect(select().value).toBe('unlimited');
  change('default');
  await save();
  expect(saves).toEqual([{ timeout: { minutes: 45 } }, { timeout: 'unlimited' }, { timeout: { minutes: 5 } }]);
});

test('a blank, zero, fractional or out-of-range custom value is never No timeout', async () => {
  stored = { minutes: 7 };
  await mount();
  for (const value of ['', ' ', '0', '-1', '1.5', '1e3', '8min', '1441', '9'.repeat(100)]) {
    type(value);
    expect(input()['aria-invalid']).toBe(true);
    expect(button().disabled).toBe(true);
    await save();
  }
  expect(saves).toHaveLength(0);
  expect(stored).toEqual({ minutes: 7 });
  for (const value of ['1', '1440']) {
    type(value);
    expect(button().disabled).toBe(false);
    await save();
    expect(stored).toEqual({ minutes: Number(value) });
  }
});

test('a failed load offers retry; a failed save keeps the last valid duration', async () => {
  stored = { minutes: 20 };
  readFails = true;
  await mount();
  expect(view.root.findAllByType('select')).toHaveLength(0);
  readFails = false;
  await act(async () => button().onClick());
  expect(input().value).toBe('20');
  writeFails = true;
  change('unlimited');
  await save();
  expect(view.root.findByProps({ role: 'alert' }).children.join('')).toContain('previous setting');
  expect(view.root.findByProps({ role: 'status' }).children.join('')).toContain('20 minutes');
  await reopen();
  expect(input().value).toBe('20');
});
