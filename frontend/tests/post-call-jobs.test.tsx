import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { QueueSnapshot, RetranscriptionJob } from '../src/contexts/PostCallJobsContext';

const storage = new Map<string, string>();
const events = new Map<string, (event: any) => void>();
const keys = new Set<(event: any) => void>();
const calls: Array<[string, any]> = [];
const empty = (): QueueSnapshot => ({ revision: 0, jobs: [], capacity: 32, residentLimit: 2, recording: false });
let snapshot = empty();
let pendingRead: Promise<QueueSnapshot> | undefined;
let pendingConfig: Promise<{ provider: string; model: string }> | undefined;
let pendingReply: Promise<void> | undefined;
let admissionError: string | undefined;
let sequence = 0;
const admitted = () => calls.filter(([name]) => name === 'start_retranscription_command');
function row(meetingId: string, options: Partial<RetranscriptionJob> = {}): RetranscriptionJob {
  return {
    id: `job-${++sequence}`, admittedRevision: sequence, meetingId, title: `Meeting ${meetingId}`, started: false, postCall: true,
    progress: 0, status: 'queued', message: 'Waiting to start', transcriptSaved: false, warning: null, commitRevision: 0,
    ...options,
  };
}
function update(id: string, change: Partial<RetranscriptionJob>, recording = false) {
  snapshot = { ...snapshot, revision: snapshot.revision + 1, recording,
    jobs: snapshot.jobs.map(job => job.id === id ? {
      ...job, ...change, commitRevision: change.transcriptSaved ? snapshot.revision + 1 : job.commitRevision,
    } : job) };
  return snapshot;
}
async function publish(next = snapshot) {
  await act(async () => events.get('retranscription-queue')!({ payload: next }));
}
const saved = { status: 'completed', started: true, progress: 100, transcriptSaved: true, commitRevision: 1, message: 'Updated' } as const;
Object.assign(globalThis, { React,
  sessionStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) },
  window: { addEventListener: (_: string, fn: any) => keys.add(fn), removeEventListener: (_: string, fn: any) => keys.delete(fn) },
});
mock.module('@tauri-apps/api/event', () => ({ listen: async (name: string, fn: any) => {
  events.set(name, fn); return () => events.delete(name);
} }));
mock.module('@tauri-apps/api/core', () => ({ invoke: async (name: string, args: any) => {
  calls.push([name, args]);
  if (name === 'retranscription_queue') return pendingRead ?? snapshot;
  if (name === 'start_retranscription_command') {
    if (admissionError) throw new Error(admissionError);
    const job = row(args.meetingId, { postCall: !!args.postCall });
    snapshot = { ...snapshot, revision: snapshot.revision + 1, jobs: [...snapshot.jobs, job] };
    const response = { jobId: job.id, queue: snapshot };
    if (pendingReply) await pendingReply;
    return response;
  }
  if (name === 'control_retranscription') {
    const { jobId, action } = args;
    if (action === 'dismiss') {
      snapshot = { ...snapshot, revision: snapshot.revision + 1, jobs: snapshot.jobs.filter(job => job.id !== jobId) };
      return snapshot;
    }
    return update(jobId, { status: action === 'pause' ? 'paused' : action === 'resume' ? 'queued' : 'cancelling' });
  }
  if (name === 'api_get_vocabulary') return { meeting: '', global: '' };
  if (name === 'api_get_post_call_transcript_config') return pendingConfig ?? { provider: 'parakeet', model: 'parakeet-tdt-0.6b-v2' };
  if (name === 'parakeet_get_available_models') return [{ name: 'parakeet-tdt-0.6b-v2', status: 'Available' }];
  if (name === 'whisper_get_available_models') return [];
} }));
mock.module('@/hooks/useDiarizationEngine', () => ({ useDiarizationEngine: () => ({ engine: 'nemotron', isNemotron: true }) }));
mock.module('@/contexts/ConfigContext', () => ({ useConfig: () => ({ selectedLanguage: null, transcriptModelConfig: {} }) }));
mock.module('@/lib/parakeet', () => ({ isVisibleParakeetModel: () => true }));
mock.module('@/lib/workspace-api', () => ({ announceChange: () => {} }));
const wrap = ({ children }: any) => <>{children}</>;
mock.module('next/link', () => ({ default: (props: any) => <a {...props} /> }));
mock.module('next/navigation', () => ({ useRouter: () => ({ push() {} }) }));
mock.module('@/components/ui/popover', () => ({ Popover: wrap, PopoverTrigger: wrap, PopoverContent: wrap }));
mock.module('@/components/ui/dialog', () => ({
  Dialog: ({ children, open }: any) => open ? children : null, DialogContent: wrap, DialogDescription: wrap,
  DialogFooter: wrap, DialogHeader: wrap, DialogTitle: wrap,
}));
mock.module('@/components/ui/select', () => ({
  Select: wrap, SelectContent: wrap, SelectItem: wrap, SelectTrigger: wrap, SelectValue: wrap,
}));
mock.module('@/hooks/useTranscriptionModels', () => ({ useTranscriptionModels: () => ({
  availableModels: [{ provider: 'whisper', name: 'fixture', displayName: 'Fixture', size_mb: 1 }],
  selectedModelKey: 'whisper:fixture', hasWhisperModel: true, hasParakeetModel: false, loadingModels: false,
  fetchModels: async () => {}, resetSelection() {}, setSelectedModelKey() {},
}) }));
mock.module('sonner', () => ({ toast: { success() {}, error() {}, info() {} } }));
mock.module('@/components/PostCallHandoffCard', () => ({ PostCallHandoffCard: ({ children, detail, onDismiss }: any) => <section onKeyDown={(event: any) => { if (event.key === 'Escape') onDismiss?.(); }}>{detail}{children}</section> }));
mock.module('@/components/ui/button', () => ({ Button: (props: any) => <button {...props} /> }));
const { PostCallJobsProvider, useMeetingJobs } = await import('../src/contexts/PostCallJobsContext');
const { PostCallProcessingDialog } = await import('../src/components/MeetingDetails/PostCallProcessingDialog');
const { RetranscriptionQueue } = await import('../src/components/Sidebar/RetranscriptionQueue');
const { RetranscribeDialog } = await import('../src/components/MeetingDetails/RetranscribeDialog');
let root: ReactTestRenderer;
const refreshA = mock(async () => {});
const refreshB = mock(async () => {});
const completeA = mock(() => {});
const completeB = mock(() => {});
function Manual({ page }: { page: string }) {
  const [open, setOpen] = React.useState(true);
  return <RetranscribeDialog open={open} onOpenChange={setOpen} meetingId={page} meetingFolderPath={`/${page}`} />;
}
function SummaryGate({ meetingId }: { meetingId: string }) {
  const { idle, admitting, resolved, commitRevision } = useMeetingJobs(meetingId);
  return <output data-eligible={idle && !admitting && resolved} data-revision={commitRevision} />;
}
function App({ page = 'a', enabled = true, manual = false }: { page?: string; enabled?: boolean; manual?: boolean }) {
  return <PostCallJobsProvider><RetranscriptionQueue expanded />
    <SummaryGate meetingId={page} />
    {manual && <Manual key={page} page={page} />}
    {page !== 'settings' && <PostCallProcessingDialog
    enabled={enabled} meetingId={page} meetingFolderPath={`/${page}`}
    onRefetchTranscripts={page === 'a' ? refreshA : refreshB}
    onComplete={page === 'a' ? completeA : completeB} />}</PostCallJobsProvider>;
}
const button = (label: string) => root.root.findAllByType('button').find(node => node.children.includes(label))!;
const control = (name: string) => root.root.findAllByType('button').find(node => node.props['aria-label'] === name)!;
beforeEach(() => {
  storage.clear(); calls.length = 0; refreshA.mockClear(); refreshB.mockClear(); completeA.mockClear(); completeB.mockClear();
  snapshot = empty(); pendingRead = undefined; admissionError = undefined; sequence = 0;
  pendingConfig = undefined; pendingReply = undefined;
});
afterEach(async () => { await act(async () => root?.unmount()); events.clear(); });

test('navigation retains work; completion refreshes only its meeting on return', async () => {
  await act(async () => { root = create(<App />); });
  await act(async () => button('Auto-detect & continue').props.onClick());
  expect(admitted()).toHaveLength(1);
  expect(admitted()[0][1].postCall).toEqual({ engine: 'nemotron', numSpeakers: null, speakersOnly: false });
  await act(async () => root.update(<App page="b" enabled={false} />));
  expect(control('Cancel retranscription for Meeting a')).toBeDefined();
  await publish(update('job-1', saved));
  expect(refreshA).not.toHaveBeenCalled();
  expect(refreshB).not.toHaveBeenCalled();
  expect(completeB).not.toHaveBeenCalled();
  await act(async () => root.update(<App enabled={false} />));
  expect(refreshA).toHaveBeenCalledTimes(1);
  expect(completeA).toHaveBeenCalledTimes(1);
  expect(root.root.findAllByType('section')).toHaveLength(0);
});

test('keep-live dismisses without enhancement or diarization', async () => {
  await act(async () => { root = create(<App />); });
  await act(async () => button('Keep live transcript').props.onClick());
  expect(calls.map(([name]) => name)).toEqual(['retranscription_queue']);
  expect(completeA).toHaveBeenCalledTimes(1);
});

test('Escape dismisses the prompt without starting work', async () => {
  await act(async () => { root = create(<App />); });
  await act(async () => root.root.findByType('section').props.onKeyDown({ key: 'Escape' }));
  expect(calls.map(([name]) => name)).toEqual(['retranscription_queue']);
  expect(completeA).toHaveBeenCalledTimes(1);
});

test('returning to an active meeting does not reopen or duplicate its job', async () => {
  await act(async () => { root = create(<App />); });
  await act(async () => button('Auto-detect & continue').props.onClick());
  await act(async () => root.update(<App page="settings" />));
  await act(async () => root.update(<App />));
  expect(button('Auto-detect & continue')).toBeUndefined();
  expect(admitted()).toHaveLength(1);
  await publish(update('job-1', saved));
  expect(completeA).toHaveBeenCalledTimes(1);
});

test('cancel targets one job and retains ownership until native completion', async () => {
  await act(async () => { root = create(<App />); });
  await act(async () => button('Auto-detect & continue').props.onClick());
  await act(async () => control('Cancel retranscription for Meeting a').props.onClick());
  expect(calls.find(([name]) => name === 'control_retranscription')?.[1]).toEqual({ jobId: 'job-1', action: 'cancel' });
  expect(control('Cancel retranscription for Meeting a').props.disabled).toBe(true);
  expect(completeA).not.toHaveBeenCalled();
  await publish(update('job-1', { status: 'cancelled', message: 'Cancelled' }));
  expect(calls.some(([name]) => name === 'diarize_meeting')).toBe(false);
  await act(async () => button('Keep live transcript').props.onClick());
  expect(completeA).toHaveBeenCalledTimes(1);
});

test('navigation during model discovery preserves the pending choice until admission settles', async () => {
  let resolveConfig!: (config: { provider: string; model: string }) => void;
  pendingConfig = new Promise(resolve => { resolveConfig = resolve; });
  await act(async () => { root = create(<App />); });
  await act(async () => button('Auto-detect & continue').props.onClick());
  expect(admitted()).toHaveLength(0);
  await act(async () => root.update(<App page="b" />));
  expect(button('Auto-detect & continue')).toBeDefined();
  await act(async () => root.update(<App />));
  expect(button('Auto-detect & continue')).toBeUndefined();
  expect(button('Keep live transcript')).toBeUndefined();
  await act(async () => root.root.findByType('section').props.onKeyDown({ key: 'Escape' }));
  expect(completeA).not.toHaveBeenCalled();
  await act(async () => resolveConfig({ provider: 'parakeet', model: 'parakeet-tdt-0.6b-v2' }));
  expect(admitted().map(([, args]) => args.meetingId)).toEqual(['a']);
  expect(control('Cancel retranscription for Meeting a')).toBeDefined();
  await publish(update('job-1', saved));
  expect(completeA).toHaveBeenCalledTimes(1);
});

test('completion can overtake a native admission reply without opening a second prompt or reverting history', async () => {
  let acknowledge!: () => void;
  pendingReply = new Promise(resolve => { acknowledge = resolve; });
  await act(async () => { root = create(<App />); });
  await act(async () => button('Auto-detect & continue').props.onClick());
  await publish(update('job-1', saved));
  expect(refreshA).toHaveBeenCalledTimes(1);
  expect(completeA).not.toHaveBeenCalled();
  expect(button('Keep live transcript')).toBeUndefined();
  expect(control('Dismiss Meeting a')).toBeDefined();
  await act(async () => acknowledge());
  expect(control('Dismiss Meeting a')).toBeDefined();
  expect(completeA).toHaveBeenCalledTimes(1);
  expect(refreshA).toHaveBeenCalledTimes(1);
  expect(admitted()).toHaveLength(1);
});

test('storage denial cannot make a native admission fail or lose the latest choice in this window', async () => {
  const original = globalThis.sessionStorage;
  const denied = () => { throw new Error('fixture storage disabled'); };
  Object.assign(globalThis, { sessionStorage: { getItem: denied, setItem: denied } });
  try {
    await act(async () => { root = create(<App page="denied" />); });
    await act(async () => button('Auto-detect & continue').props.onClick());
    expect(admitted()).toHaveLength(1);
    expect(control('Cancel retranscription for Meeting denied')).toBeDefined();
    expect(root.root.findAllByProps({ role: 'alert' })).toHaveLength(0);
    await publish(update('job-1', { status: 'failed', transcriptSaved: true, message: 'Speaker pass failed' }));
    await act(async () => button('Keep saved transcript').props.onClick());
    expect(completeB).toHaveBeenCalledTimes(1);
    await act(async () => root.update(<App page="settings" />));
    await act(async () => root.update(<App page="denied" />));
    expect(button('Retry speakers')).toBeUndefined();
    expect(admitted()).toHaveLength(1);
  } finally {
    Object.assign(globalThis, { sessionStorage: original });
  }
});

test('two meetings queue immediately, pause survives navigation, live state and a full WebView remount', async () => {
  await act(async () => { root = create(<App />); });
  await act(async () => button('Auto-detect & continue').props.onClick());
  await publish(update('job-1', { status: 'running', started: true, progress: 44 }));
  await act(async () => root.update(<App page="b" />));
  await act(async () => button('Auto-detect & continue').props.onClick());
  expect(admitted().map(([, args]) => args.meetingId)).toEqual(['a', 'b']);
  await act(async () => control('Pause retranscription for Meeting a').props.onClick());
  await publish(update('job-2', { status: 'waitingForRecording' }, true));
  await act(async () => root.unmount());
  expect(events.size).toBe(0);
  await act(async () => { root = create(<App />); });
  expect(button('Auto-detect & continue')).toBeUndefined();
  expect(control('Resume retranscription for Meeting a')).toBeDefined();
  expect(root.root.findByProps({ role: 'progressbar' }).props['aria-valuenow']).toBe(44);
  expect(JSON.stringify(root.toJSON())).toContain('Waiting for recording');
  await publish(update('job-2', { status: 'running', started: true }));
  await act(async () => control('Resume retranscription for Meeting a').props.onClick());
  expect(calls.filter(([name]) => name === 'control_retranscription').map(([, args]) => args))
    .toEqual([{ jobId: 'job-1', action: 'pause' }, { jobId: 'job-1', action: 'resume' }]);
  expect(admitted()).toHaveLength(2);
  await publish(update('job-2', saved));
  expect(completeA).not.toHaveBeenCalled();
  expect(refreshA).not.toHaveBeenCalled();
});

test('manual submission closes immediately; a later completion refreshes only that meeting', async () => {
  await act(async () => { root = create(<App manual enabled={false} />); });
  await act(async () => button('Add to queue').props.onClick());
  expect(button('Add to queue')).toBeUndefined();
  expect(admitted()[0][1]).toMatchObject({ meetingId: 'a', model: 'fixture', provider: 'whisper' });
  expect(admitted()[0][1].postCall).toBeUndefined();
  await act(async () => root.update(<App manual page="b" enabled={false} />));
  await act(async () => button('Add to queue').props.onClick());
  expect(admitted()).toHaveLength(2);
  const stale = snapshot;
  await publish(update('job-1', saved));
  expect(refreshB).not.toHaveBeenCalled();
  await publish(update('job-2', saved));
  await publish(stale);
  expect(refreshB).toHaveBeenCalledTimes(1);
  expect(completeB).not.toHaveBeenCalled();
  expect(control('Cancel retranscription for Meeting b')).toBeUndefined();
  await act(async () => control('Dismiss Meeting b').props.onClick());
  expect(control('Dismiss Meeting a')).toBeDefined();
});

test('speaker failure retains committed transcript and retry asks only for the speaker pass', async () => {
  await act(async () => { root = create(<App />); });
  await act(async () => button('Auto-detect & continue').props.onClick());
  await publish(update('job-1', { status: 'running', progress: 90, transcriptSaved: true }));
  expect(refreshA).toHaveBeenCalledTimes(1);
  expect(completeA).not.toHaveBeenCalled();
  await publish(update('job-1', { status: 'failed', message: 'Transcript saved. Speaker identification failed: fixture' }));
  expect(button('Keep saved transcript')).toBeDefined();
  await act(async () => button('Retry speakers').props.onClick());
  expect(admitted()[1][1].postCall.speakersOnly).toBe(true);
  expect(admitted()[1][1].model).toBeNull();
  await publish(update('job-2', saved));
  expect(completeA).toHaveBeenCalledTimes(1);
  expect(calls.some(([command]) => command === 'diarize_meeting')).toBe(false);
});

test('dismissal and reload keep a speaker-only retry even when an older result is visible again', async () => {
  snapshot = { ...snapshot, revision: 10, jobs: [
    row('a', { ...saved, title: 'Old attempt' }),
    row('a', { transcriptSaved: true, commitRevision: 9, status: 'failed', message: 'Speaker pass failed' }),
  ] };
  await act(async () => { root = create(<App page="settings" />); });
  await act(async () => control('Dismiss Meeting a').props.onClick());
  await act(async () => root.unmount());
  await act(async () => { root = create(<App />); });
  expect(completeA).not.toHaveBeenCalled();
  expect(button('Keep saved transcript')).toBeDefined();
  await act(async () => button('Retry speakers').props.onClick());
  expect(admitted()[0][1].postCall.speakersOnly).toBe(true);
  expect(calls.some(([name]) => name === 'api_get_post_call_transcript_config')).toBe(false);
});

test('a stale initial read cannot overwrite newer native progress; duplicate terminal events settle once', async () => {
  let release!: (value: QueueSnapshot) => void;
  pendingRead = new Promise(resolve => { release = resolve; });
  await act(async () => { root = create(<App />); });
  expect(button('Auto-detect & continue')).toBeUndefined();
  snapshot = { ...snapshot, revision: 5, jobs: [row('a', { status: 'paused', progress: 47, started: true })] };
  await publish();
  await act(async () => release(empty()));
  expect(control('Resume retranscription for Meeting a')).toBeDefined();
  expect(button('Auto-detect & continue')).toBeUndefined();
  await publish(update('job-1', saved));
  await publish();
  expect(refreshA).toHaveBeenCalledTimes(1);
  expect(completeA).toHaveBeenCalledTimes(1);
  expect(admitted()).toHaveLength(0);
});

test('failed final refresh keeps the summary gate closed; retry does not rerun either pass', async () => {
  refreshA.mockRejectedValueOnce(new Error('fixture'));
  snapshot = { ...snapshot, revision: 2, jobs: [row('a', saved)] };
  await act(async () => { root = create(<App />); });
  expect(completeA).not.toHaveBeenCalled();
  await act(async () => button('Retry refresh').props.onClick());
  expect(completeA).toHaveBeenCalledTimes(1);
  expect(refreshA).toHaveBeenCalledTimes(2);
  expect(admitted()).toHaveLength(0);
});

test('a previous session marker cannot bypass queue hydration, a live call or an active retry', async () => {
  storage.set('post-call-processing:a', 'completed');
  let release!: (value: QueueSnapshot) => void;
  pendingRead = new Promise(resolve => { release = resolve; });
  await act(async () => { root = create(<App />); });
  expect(completeA).not.toHaveBeenCalled();
  snapshot = { ...snapshot, revision: 7, recording: true, jobs: [
    row('a', saved), row('a', { status: 'waitingForRecording' }),
  ] };
  await act(async () => release(snapshot));
  expect(completeA).not.toHaveBeenCalled();
  await publish(update('job-2', { status: 'running', started: true }));
  expect(completeA).not.toHaveBeenCalled();
  await publish(update('job-2', { status: 'failed' }));
  expect(button('Retry')).toBeDefined();
  expect(completeA).not.toHaveBeenCalled();
});

test('dismissing history does not release a failed or in-flight refresh', async () => {
  let release!: () => void;
  refreshA.mockRejectedValueOnce(new Error('fixture'))
    .mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  snapshot = { ...snapshot, revision: 1, jobs: [row('a', saved)] };
  await act(async () => { root = create(<App />); });
  await act(async () => control('Dismiss Meeting a').props.onClick());
  expect(completeA).not.toHaveBeenCalled();
  await act(async () => button('Retry refresh').props.onClick());
  expect(completeA).not.toHaveBeenCalled();
  await act(async () => release());
  expect(completeA).toHaveBeenCalledTimes(1);
  expect(refreshA).toHaveBeenCalledTimes(2);
});

test('a newer commit overtakes a slow read and remains required when its history is dismissed', async () => {
  let finishText!: () => void;
  let finishLabels!: () => void;
  refreshA.mockImplementationOnce(() => new Promise<void>(resolve => { finishText = resolve; }))
    .mockImplementationOnce(() => new Promise<void>(resolve => { finishLabels = resolve; }));
  snapshot = { ...snapshot, revision: 5, jobs: [
    row('a', { ...saved, title: 'Old' }),
    row('a', { status: 'running', started: true, transcriptSaved: true, commitRevision: 5 }),
  ] };
  await act(async () => { root = create(<App />); });
  expect(refreshA).toHaveBeenCalledTimes(1);
  await publish(update('job-2', saved));
  expect(refreshA).toHaveBeenCalledTimes(2);
  await act(async () => control('Dismiss Meeting a').props.onClick());
  await act(async () => finishText());
  expect(completeA).not.toHaveBeenCalled();
  expect(root.root.findByType('output').props['data-revision']).toBe(6);
  await act(async () => finishLabels());
  expect(completeA).toHaveBeenCalledTimes(1);
  expect(completeA).toHaveBeenCalledWith(6);
  await publish({ ...snapshot, revision: 8, recording: true });
  expect(root.root.findByType('output').props['data-eligible']).toBe(false);
  await publish({ ...snapshot, revision: 9, recording: false });
  expect(root.root.findByType('output').props['data-eligible']).toBe(true);
  expect(refreshA).toHaveBeenCalledTimes(2);
  expect(completeA).toHaveBeenCalledTimes(1);
});

test('a fast failed attempt closes an earlier summary gate until Keep, including after remount', async () => {
  snapshot = { ...snapshot, revision: 1, jobs: [row('a', saved)] };
  await act(async () => { root = create(<App />); });
  expect(completeA).toHaveBeenCalledTimes(1);
  snapshot = { ...snapshot, revision: 3, jobs: [...snapshot.jobs, row('a', { status: 'failed' })] };
  await publish();
  expect(root.root.findByType('output').props['data-eligible']).toBe(false);
  await act(async () => button('Keep live transcript').props.onClick());
  expect(completeA).toHaveBeenCalledTimes(2);
  await act(async () => root.unmount());
  await act(async () => { root = create(<App />); });
  expect(root.root.findByType('output').props['data-eligible']).toBe(true);
  expect(button('Retry')).toBeUndefined();
  expect(completeA).toHaveBeenCalledTimes(3);
  expect(admitted()).toHaveLength(0);
});

test('queue admission errors can be dismissed without cancelling other meetings', async () => {
  snapshot = { ...snapshot, revision: 1, jobs: [row('b', { status: 'running', started: true })] };
  admissionError = 'Queue is full';
  await act(async () => { root = create(<App />); });
  await act(async () => button('Auto-detect & continue').props.onClick());
  expect(root.root.findByProps({ role: 'alert' }).children).toContain('Queue is full');
  await act(async () => button('Keep live transcript').props.onClick());
  expect(completeA).toHaveBeenCalledTimes(1);
  expect(control('Cancel retranscription for Meeting b')).toBeDefined();
  expect(calls.some(([name]) => name === 'control_retranscription')).toBe(false);
});
