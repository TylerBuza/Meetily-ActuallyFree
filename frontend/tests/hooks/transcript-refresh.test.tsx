import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

const page = (text: string) => ({
  transcripts: [{ id: text, text, timestamp: '2026-10-01T00:00:00Z', speaker: 'Guest' }],
  total_count: 1, has_more: false,
});
const reads: Array<ReturnType<typeof deferred<ReturnType<typeof page>>>> = [];
mock.module('@tauri-apps/api/core', () => ({
  invoke: async (name: string, args: { meetingId: string }) => {
    if (name === 'api_get_meeting_metadata') return { id: args.meetingId };
    if (name === 'api_get_meeting_transcripts') return reads.shift()?.promise ?? page(args.meetingId);
    throw new Error(`Unexpected command ${name}`);
  },
}));
const { usePaginatedTranscripts } = await import('../../src/hooks/usePaginatedTranscripts');
let view: ReturnType<typeof usePaginatedTranscripts>;
let root: ReactTestRenderer;
function View({ id }: { id: string }) {
  view = usePaginatedTranscripts({ meetingId: id });
  return null;
}
beforeEach(async () => {
  reads.length = 0;
  await act(async () => { root = create(<View id="first" />); });
});
afterEach(async () => { await act(async () => root.unmount()); });

test('a superseded transcript refresh waits for the newer read before acknowledging a commit', async () => {
  const old = deferred<ReturnType<typeof page>>();
  const latest = deferred<ReturnType<typeof page>>();
  reads.push(old, latest);
  const complete = mock(() => {});
  let first!: Promise<void>, second!: Promise<void>;
  await act(async () => { first = view.refetch().then(complete); });
  await act(async () => { second = view.refetch(); });
  await act(async () => old.resolve(page('outdated')));
  expect(complete).not.toHaveBeenCalled();
  expect(view.transcripts[0].text).toBe('first');
  expect(view.isLoading).toBe(true);
  await act(async () => {
    latest.resolve(page('with labels'));
    await Promise.all([first, second]);
  });
  expect(complete).toHaveBeenCalledTimes(1);
  expect(view.transcripts[0].text).toBe('with labels');
  expect(view.isLoading).toBe(false);
});

test('the newest failed read rejects all outstanding refreshes so the transcript can be retried', async () => {
  const old = deferred<ReturnType<typeof page>>();
  const latest = deferred<ReturnType<typeof page>>();
  reads.push(old, latest);
  const complete = mock(() => {});
  const fail = mock(() => {});
  await act(async () => { void view.refetch().then(complete, fail); });
  await act(async () => { void view.refetch().then(complete, fail); });
  await act(async () => latest.reject(new Error('fixture read error')));
  await act(async () => old.resolve(page('outdated')));
  expect(complete).not.toHaveBeenCalled();
  expect(fail).toHaveBeenCalledTimes(2);
  expect(view.transcripts[0].text).toBe('first');
  expect(view.error).toBeNull();
  await act(async () => { await view.refetch().then(complete); });
  expect(complete).toHaveBeenCalledTimes(1);
});

test('a detached callback cannot supersede the next meeting’s initial load', async () => {
  const detached = view.refetch;
  const latest = deferred<ReturnType<typeof page>>();
  reads.push(latest);
  await act(async () => root.update(<View id="second" />));
  await act(async () => { await detached(); });
  await act(async () => latest.resolve(page('second meeting')));
  expect(view.metadata?.id).toBe('second');
  expect(view.transcripts[0].text).toBe('second meeting');
  expect(view.isLoading).toBe(false);
});
