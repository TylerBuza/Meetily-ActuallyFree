import React from 'react';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { SummarySnapshot } from '../../src/lib/summary-watch';

const previous = { markdown: 'My edited notes' };
const pending = { meeting_id: 'a', process_id: 'native-a', status: 'pending', data: previous, userEdited: true };
const completed = { ...pending, status: 'completed', data: { markdown: 'New notes' }, userEdited: false };
const idle = { meeting_id: 'a', process_id: null, status: 'idle' };
const transcript = { transcripts: [{ text: 'Synthetic text', timestamp: '10:10' }], total_count: 1 };
const calls: Array<[string, any]> = [];
const updates: any[] = [];
const toasts: string[] = [];
const events = new Set<(event: any) => void>();
let refreshes: number;
let response: SummarySnapshot;
let read: (id: string) => Promise<SummarySnapshot>;
let start: () => Promise<{ process_id: string }>;
let cancel: () => Promise<boolean>;
let fetchText: () => Promise<typeof transcript>;

mock.module('@tauri-apps/api/core', () => ({ invoke: async (name: string, args: any) => {
  calls.push([name, args]);
  if (name === 'api_get_summary') return read(args.meetingId);
  if (name === 'api_cancel_summary') return cancel();
  if (name === 'api_process_transcript') return start();
  if (name === 'api_get_meeting_transcripts') return fetchText();
  throw new Error(`unexpected ${name}`);
} }));
mock.module('@tauri-apps/api/event', () => ({ listen: async (_: string, fn: (event: any) => void) => {
  events.add(fn);
  return () => { events.delete(fn); };
} }));
mock.module('@/lib/summary-language-preferences', () => ({
  readMeetingSummaryLanguage: async () => ({ language: 'en' }),
  readCachedDetectedSummaryLanguage: async () => null,
  detectAndCacheSummaryLanguage: async () => null,
}));
const toast = (message: string) => toasts.push(message);
mock.module('sonner', () => ({ toast: { info: toast, success: toast, error: toast, warning: toast } }));
mock.module('@/lib/analytics', () => ({ default: {
  trackSummaryGenerationStarted: async () => {}, trackSummaryGenerationCompleted: async () => {},
} }));
const { useSummaryGeneration } = await import('../../src/hooks/meeting-details/useSummaryGeneration');
let current: ReturnType<typeof useSummaryGeneration>;
const roots: ReactTestRenderer[] = [];
function Probe({ id }: { id: string }) {
  current = useSummaryGeneration({
    meeting: { id, created_at: '2026-09-18' }, transcripts: [],
    modelConfig: { provider: 'claude', model: 'test', whisperModel: 'base' },
    isModelConfigLoading: false, selectedTemplate: 'standard',
    setAiSummary: (value, auto) => updates.push({ value, auto }),
    onMeetingUpdated: async () => { refreshes++; },
  });
  return null;
}
async function mount(id = 'a') {
  let root!: ReactTestRenderer;
  await act(async () => { root = create(<Probe id={id} />); });
  roots.push(root);
  return root;
}
function emit(stage: string, processId = 'native-a') {
  for (const fn of events) fn({ payload: { meetingId: 'a', processId, stage, data: { markdown: 'Stale event' } } });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { resolve, promise };
}

// Drive the actual status reader without using wall time. React's own timers
// are unaffected; the map exposes leaked timers and overlapping reads.
const schedule = globalThis.setTimeout;
const clear = globalThis.clearTimeout;
const ticks = new Map<object, () => Promise<void>>();
beforeEach(() => {
  response = pending;
  read = async () => response;
  cancel = async () => { response = { ...pending, status: 'cancelled' }; return true; };
  start = async () => { response = pending; return { process_id: 'native-a' }; };
  fetchText = async () => transcript;
  calls.length = updates.length = toasts.length = refreshes = 0;
  globalThis.setTimeout = ((fn: any, delay: number, ...args: any[]) => {
    if (delay !== 5000) return schedule(fn, delay, ...args);
    const handle = {};
    ticks.set(handle, fn);
    return handle;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle: any) => {
    if (!ticks.delete(handle)) clear(handle);
  }) as typeof clearTimeout;
});
afterEach(async () => {
  await act(async () => { roots.splice(0).forEach((root) => root.unmount()); });
  globalThis.setTimeout = schedule;
  globalThis.clearTimeout = clear;
  expect(ticks.size).toBe(0);
  expect(events.size).toBe(0);
});
const tick = () => {
  expect(ticks.size).toBe(1);
  return [...ticks.values()][0]();
};

test('a recovered run outlives 200 polls with one timer and one terminal refresh', async () => {
  await mount();
  expect(current.summaryStatus).toBe('regenerating');
  await act(async () => { for (let i = 0; i < 205; i++) await tick(); });
  expect(current.summaryStatus).toBe('regenerating');
  expect(updates).toHaveLength(1);
  expect(toasts).toHaveLength(0);
  response = completed;
  await act(async () => { emit('completed', 'stale-id'); });
  expect(refreshes).toBe(0);
  await act(async () => { emit('completed'); emit('completed'); });
  expect(current.summaryStatus).toBe('completed');
  expect(updates.at(-1).value).toEqual(completed.data);
  expect(refreshes).toBe(1);
  expect(ticks.size).toBe(0);
});

test('historical completion and interrupted runs never replay or auto-start', async () => {
  response = completed;
  const root = await mount();
  expect(current.summaryStatus).toBe('completed');
  expect(toasts).toHaveLength(0);
  expect(refreshes).toBe(0);
  await act(async () => root.unmount());
  response = { ...pending, status: 'failed', error: 'interrupted', data: null };
  await mount();
  expect(current.summaryStatus).toBe('error');
  expect(current.summaryError).toBe('interrupted');
  expect(updates.at(-1).auto).toBe(false);
  expect(ticks.size).toBe(0);
});

test('Generate waits for hydration and retry cannot replay a settled result over edits', async () => {
  const delayed = deferred<SummarySnapshot>();
  read = () => delayed.promise;
  await mount();
  expect(current.summaryStatus).toBe('checking');
  await act(async () => {
    expect(await current.handleGenerateSummary()).toBe(false);
    await current.handleRegenerateSummary();
  });
  expect(calls).toHaveLength(1);
  await act(async () => { delayed.resolve(completed); });
  await act(async () => { current.setUserEdited(true); current.retryStatus(); emit('completed'); });
  expect(calls).toHaveLength(1);
  expect(updates).toHaveLength(1);
  expect(current.userEdited).toBe(true);
});

test('only the current completed unedited snapshot is offered to action extraction', async () => {
  response = { ...completed, actionVersion: 'eligible', data: JSON.stringify(completed.data) };
  const root = await mount();
  expect(current.actionSource?.actionVersion).toBe('eligible');
  expect(current.actionSource?.data).toBe(updates.at(-1).value);
  await act(async () => { current.setUserEdited(true); });
  expect(current.actionSource).toBeNull();
  await act(async () => root.unmount());

  response = { ...pending, userEdited: false, actionVersion: 'stale' };
  await mount();
  expect(current.actionSource).toBeNull();
  response = { ...response, status: 'cancelled' };
  await act(async () => { await tick(); });
  expect(current.actionSource).toBeNull();
  expect(updates.at(-1).value).toEqual(previous);
});

test('missing process identity and stale meeting replies cannot authorize Stop or a new run', async () => {
  response = { ...pending, process_id: null };
  const root = await mount();
  expect(current.statusUnavailable).toBe(true);
  expect(await current.handleGenerateSummary()).toBe(false);
  const late = deferred<SummarySnapshot>();
  read = () => late.promise;
  await act(async () => current.retryStatus());
  read = async () => ({ ...completed, meeting_id: 'b' });
  await act(async () => root.update(<Probe id="b" />));
  await act(async () => { late.resolve(pending); emit('generating'); });
  expect(current.summaryStatus).toBe('completed');
  expect(updates.map(u => u.value)).toEqual([completed.data]);
  expect(ticks.size).toBe(0);
});

test('Stop after navigation targets the native ID, preserves edits and ignores late events', async () => {
  const first = await mount();
  await act(async () => first.unmount());
  await mount();
  await act(async () => current.handleStopGeneration());
  expect(calls).toContainEqual(['api_cancel_summary', { meetingId: 'a', processId: 'native-a' }]);
  expect(current.summaryStatus).toBe('idle');
  expect(current.userEdited).toBe(true);
  expect(toasts).toEqual(['Summary generation stopped']);
  response = completed;
  await act(async () => { emit('completed'); });
  expect(updates.at(-1).value).toEqual(previous);
  expect(refreshes).toBe(0);
  expect(ticks.size).toBe(0);
});

test('completion winning Stop refreshes the title once, without a stopped message', async () => {
  response = idle;
  await mount();
  await act(async () => { await current.handleGenerateSummary(); });
  cancel = async () => { response = completed; return false; };
  await act(async () => current.handleStopGeneration());
  expect(current.summaryStatus).toBe('completed');
  expect(current.userEdited).toBe(false);
  expect(refreshes).toBe(1);
  expect(toasts).toContain('Summary generated successfully!');
  expect(toasts).not.toContain('Summary generation stopped');
  expect(ticks.size).toBe(0);
});

test('an accepted Stop awaits committed cancellation even if a success event arrives first', async () => {
  response = { ...completed, data: previous, userEdited: true };
  await mount();
  await act(async () => current.handleRegenerateSummary());
  cancel = async () => true;
  await act(async () => current.handleStopGeneration());
  await act(async () => { emit('completed'); });
  expect(current.summaryStatus).toBe('regenerating');
  expect(toasts).not.toContain('Summary generation stopped');
  expect(refreshes).toBe(0);
  response = { ...pending, status: 'cancelled' };
  await act(async () => { await tick(); });
  expect(current.summaryStatus).toBe('idle');
  expect(current.userEdited).toBe(true);
  expect(updates.at(-1).value).toEqual(previous);
  expect(toasts.at(-1)).toBe('Summary generation stopped');
  expect(refreshes).toBe(0);
});

test('a rejected start reattaches to a concurrent job and Stop targets its native ID', async () => {
  response = idle;
  await mount();
  start = async () => { response = pending; throw new Error('Another view started a summary'); };
  await act(async () => { expect(await current.handleGenerateSummary()).toBe(false); });
  expect(current.summaryStatus).toBe('regenerating');
  expect(current.summaryError).toBeNull();
  await act(async () => current.handleStopGeneration());
  expect(calls).toContainEqual(['api_cancel_summary', { meetingId: 'a', processId: 'native-a' }]);
  expect(current.summaryStatus).toBe('idle');
  expect(updates.at(-1).value).toEqual(previous);
});

test('failed cancellation remains stoppable; a rejected status read does not lose ownership', async () => {
  await mount();
  cancel = async () => { throw new Error('IPC failed'); };
  read = async () => { throw new Error('unavailable'); };
  await act(async () => current.handleStopGeneration());
  expect(toasts[0]).toContain('Could not cancel');
  expect(current.summaryStatus).toBe('regenerating');
  await act(async () => { await tick(); await tick(); });
  expect(ticks.size).toBe(0);
  expect(current.statusUnavailable).toBe(true);
  read = async () => response;
  await act(async () => current.retryStatus());
  expect(current.statusUnavailable).toBe(false);
  cancel = async () => { response = { ...pending, status: 'cancelled' }; return true; };
  await act(async () => current.handleStopGeneration());
  expect(current.summaryStatus).toBe('idle');
});

test('unmounted and replaced views cannot interfere, even during an outstanding read', async () => {
  const late = deferred<SummarySnapshot>();
  read = () => late.promise;
  const first = await mount();
  read = async () => pending;
  await mount();
  await act(async () => first.unmount());
  await act(async () => { late.resolve(completed); });
  expect(updates.map(u => u.value)).toEqual([previous]);
  expect(ticks.size).toBe(1);
  expect(refreshes).toBe(0);
});

test('a slow poll and repeated progress events do not start concurrent reads', async () => {
  await mount();
  const late = deferred<SummarySnapshot>();
  read = () => late.promise;
  await act(async () => { void tick(); emit('completed'); emit('completed'); });
  expect(calls.filter(([cmd]) => cmd === 'api_get_summary')).toHaveLength(2);
  expect(ticks.size).toBe(0);
  await act(async () => { late.resolve(completed); });
  expect(refreshes).toBe(1);
  expect(ticks.size).toBe(0);
});

test('Stop during preflight prevents submission and never cancels by meeting alone', async () => {
  response = idle;
  await mount();
  const late = deferred<typeof transcript>();
  fetchText = () => late.promise;
  await act(async () => { void current.handleGenerateSummary(); });
  await act(async () => current.handleStopGeneration());
  await act(async () => { late.resolve(transcript); });
  expect(calls.some(([cmd]) => ['api_cancel_summary', 'api_process_transcript'].includes(cmd))).toBe(false);
  expect(calls.filter(([cmd]) => cmd === 'api_get_meeting_transcripts')).toHaveLength(1);
  expect(current.summaryStatus).toBe('idle');
});

test('returning during start acknowledgement joins the start and remains stoppable', async () => {
  response = idle;
  const root = await mount();
  const late = deferred<{ process_id: string }>();
  start = () => late.promise;
  await act(async () => { void current.handleGenerateSummary(); });
  await act(async () => root.unmount());
  await mount();
  expect(current.summaryStatus).toBe('processing');
  expect(await current.handleGenerateSummary()).toBe(false);
  await act(async () => { void current.handleStopGeneration(); });
  response = pending;
  await act(async () => { late.resolve({ process_id: 'native-a' }); });
  expect(calls.filter(([cmd]) => cmd === 'api_process_transcript')).toHaveLength(1);
  expect(calls).toContainEqual(['api_cancel_summary', { meetingId: 'a', processId: 'native-a' }]);
  expect(current.summaryStatus).toBe('idle');
  expect(toasts.at(-1)).toBe('Summary generation stopped');
});

test('Stop while awaiting start acknowledgement follows that ID across navigation', async () => {
  response = idle;
  const root = await mount();
  const late = deferred<{ process_id: string }>();
  start = () => late.promise;
  await act(async () => { void current.handleGenerateSummary(); });
  expect(calls.at(-1)?.[0]).toBe('api_process_transcript');
  await act(async () => { void current.handleStopGeneration(); });
  response = { ...completed, meeting_id: 'b', data: { markdown: 'B' } };
  await act(async () => root.update(<Probe id="b" />));
  await act(async () => { late.resolve({ process_id: 'accepted-id' }); });
  expect(calls.at(-1)).toEqual(['api_cancel_summary', { meetingId: 'a', processId: 'accepted-id' }]);
  expect(updates.at(-1).value).toEqual({ markdown: 'B' });
  expect(current.summaryStatus).toBe('completed');
});

test('a delayed Stop reply cannot stop a newer run or hide its provider error', async () => {
  await mount();
  const late = deferred<boolean>();
  cancel = () => late.promise;
  await act(async () => { void current.handleStopGeneration(); });
  response = { ...pending, process_id: 'replacement' };
  await act(async () => { await tick(); });
  await act(async () => { late.resolve(false); emit('cancelled', 'native-a'); });
  expect(current.summaryStatus).toBe('regenerating');
  response = { ...response, status: 'failed', error: 'LLM API request failed: provider cancelled' };
  await act(async () => { await tick(); });
  expect(current.summaryStatus).toBe('error');
  expect(current.summaryError).toContain('provider cancelled');
  expect(updates.at(-1).value).toEqual(previous);
  expect(toasts).not.toContain('Summary generation stopped');
});
