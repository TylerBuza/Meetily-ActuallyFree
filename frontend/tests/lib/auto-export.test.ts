import { afterEach, expect, test } from 'bun:test';
import { inflateRawSync } from 'node:zlib';
import { createAutoExportRunner, exportFailure, type AutoExportJob, type RenderResult } from '../../src/lib/auto-export';
import { renderAutoExport } from '../../src/lib/auto-export-render';

const job: AutoExportJob = {
  ticket: 'first',
  format: 'markdown',
  meeting: { id: 'meeting', title: 'Kickoff', created_at: '2026-09-14T14:30:05Z', duration_seconds: 3725 },
  summary: { markdown: '# Goals\n\nFinish the plan', original_markdown: 'Hidden', english_cache: 'Hidden' },
  transcripts: [
    { id: '1', text: 'Start', speaker: 'You + Ana', audio_start_time: 0 },
    { id: '2', text: 'End of meeting', speaker: 'Speaker 2', audio_start_time: 3723.75 },
  ],
};

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
async function document(overrides: Partial<AutoExportJob> = {}) {
  const result = await renderAutoExport({ ...job, ...overrides });
  if ('error' in result) throw new Error(result.error);
  return decode(result.bytes);
}

test('one saved document includes the visible summary and every ordered original turn', async () => {
  const markdown = await document();
  expect(markdown).toStartWith('# Kickoff\n');
  expect(markdown).toContain('2026');
  expect(markdown).toContain('## AI summary\n\n### Goals\n\nFinish the plan');
  expect(markdown).toContain('## Transcript\n\n[00:00] **You + Ana:** Start');
  expect(markdown).toEndWith('[1:02:03] **Speaker 2:** End of meeting');
  expect(markdown).not.toContain('Hidden');
  expect(await document({ summary: null })).not.toContain('AI summary');
  expect(await document({ summary: { markdown: '', original_markdown: 'Hidden' } })).not.toContain('Hidden');
  const blocks = [{ type: 'paragraph', content: [{ text: '会議の記録' }] }];
  expect(await document({ summary: { markdown: '', summary_json: blocks } })).toContain('会議の記録');
  expect(await document({ summary: 'Legacy summary' })).toContain('Legacy summary');
  expect(await document({ format: 'txt' })).toContain('[00:00] You + Ana: Start');
  expect(JSON.parse(await document({ format: 'json' })).markdown).toBe(markdown);
});

test('bad saved rows, corrupt blocks and unrepresentable text fail without document bytes', async () => {
  for (const input of [
    { transcripts: [job.transcripts[0], job.transcripts[0]] },
    { transcripts: [{ id: '1', text: 'Incomplete', audio_start_time: Infinity }] },
    { summary: { summary_json: [{ type: 'paragraph', content: [{ text: 12 }] }] } },
    { summary: { unfamiliar: 'Not empty' } },
  ]) {
    expect(await renderAutoExport({ ...job, ...input })).toEqual({ error: 'read' });
  }
  expect(await renderAutoExport({ ...job, format: 'pdf', summary: '日本語' })).toEqual({ error: 'unsupported' });
  expect(await renderAutoExport({ ...job, format: 'docx', summary: 'Invalid\u0000XML' })).toEqual({ error: 'unsupported' });
  expect(await renderAutoExport({ ...job, format: 'docx', summary: `A${'\n'.repeat(75_000)}B` })).toEqual({ error: 'too_large' });
  expect(exportFailure('private details')).not.toContain('private details');
});

// Use Tauri's real invoke() wrapper. Its mockIPC helper discards the third
// argument, so capture headers at the WebView transport boundary instead.
type Ipc = (cmd: string, args: unknown, options?: { headers: Record<string, string> }) => unknown;
function transport(invoke: Ipc) {
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: { invoke } } });
}
afterEach(() => { Reflect.deleteProperty(globalThis, 'window'); });

test('real worker produces PDF and Word bytes, tags superseded jobs and reports encoding failure once', async () => {
  const jobs = [
    { ...job, format: 'pdf' },
    { ...job, format: 'docx', ticket: 'second', summary: '会議' },
    { ...job, format: 'pdf', ticket: 'third', summary: '会議' },
  ];
  const finish: Array<{ headers: Record<string, string>; bytes: Uint8Array }> = [];
  const claims: unknown[] = [];
  transport((cmd, args, opts) => {
    if (cmd === 'api_next_auto_export') {
      claims.push(args);
      return jobs.length ? { state: 'ready', job: jobs.shift() } : { state: 'idle' };
    }
    if (cmd !== 'api_finish_auto_export' || !opts || !(args instanceof Uint8Array)) throw new Error(cmd);
    finish.push({ bytes: args, headers: opts.headers });
    if (opts.headers['x-meetily-error']) return { state: 'failed', reason: 'unsupported' };
    return { state: finish.length === 1 ? 'superseded' : 'saved' };
  });
  const failures: string[] = [];
  const runner = createAutoExportRunner(reason => failures.push(reason));
  await runner.wake();
  runner.stop();
  expect(claims).toEqual([{ recover: true }, { recover: false }, { recover: false }, { recover: false }]);
  expect(failures).toEqual(['unsupported']);
  expect(finish.map(call => call.headers['x-meetily-ticket'])).toEqual(['first', 'second', 'third']);
  expect(decode(finish[0].bytes)).toStartWith('%PDF-');
  expect(decode(finish[0].bytes)).toContain('End of meeting');
  expect(decode(finish[0].bytes)).toEndWith('%%EOF');
  // Inspect the actual XML, including the text a PDF could not represent.
  // Packer uses a normal ZIP local header with a DEFLATE payload.
  const zip = Buffer.from(finish[1].bytes);
  const header = zip.indexOf('word/document.xml') - 30;
  expect(zip.readUInt32LE(header)).toBe(0x04034b50);
  expect(zip.readUInt16LE(header + 8)).toBe(8);
  const start = header + 30 + zip.readUInt16LE(header + 26) + zip.readUInt16LE(header + 28);
  const xml = inflateRawSync(zip.subarray(start, start + zip.readUInt32LE(header + 18))).toString();
  expect(xml).toContain('会議');
  expect(xml).toContain('You + Ana:');
  expect(xml).toContain('End of meeting');
  expect(finish[2].headers['x-meetily-error']).toBe('unsupported');
  expect(finish[2].bytes.byteLength).toBe(0);
});

test('bursts during an idle reply and a render coalesce without losing the next save', async () => {
  let calls = 0;
  let renders = 0;
  const failures: string[] = [];
  const runner = createAutoExportRunner(reason => failures.push(reason), async () => {
    renders++;
    for (let i = 0; i < 10; i++) await runner.wake();
    return { bytes: new TextEncoder().encode('# Updated') };
  });
  transport(async cmd => {
    if (cmd === 'api_finish_auto_export') return { state: 'saved' };
    calls++;
    if (calls === 1) await runner.wake();
    return calls === 2 ? { state: 'ready', job } : { state: 'idle' };
  });
  await runner.wake();
  runner.stop();
  await runner.wake();
  expect({ calls, renders, failures }).toEqual({ calls: 3, renders: 1, failures: [] });
});

test('unmount aborts rendering; no failure or stale finish is sent by the old page', async () => {
  const commands: string[] = [];
  transport(cmd => {
    commands.push(cmd);
    return { state: 'ready', job };
  });
  const errors: string[] = [];
  const runner = createAutoExportRunner(reason => errors.push(reason), (_, signal) => new Promise<RenderResult>(resolve => {
    signal.addEventListener('abort', () => resolve({ error: 'render' }));
    runner.stop();
  }));
  await runner.wake();
  expect(errors).toEqual([]);
  expect(commands).toEqual(['api_next_auto_export']);
});

test('read failures, a crashed renderer and a rejected claim have bounded error paths', async () => {
  const errors: string[] = [];
  const runner = createAutoExportRunner(reason => errors.push(reason), async () => { throw new Error('private'); });
  let n = 0;
  transport((cmd, _, opts) => {
    if (cmd === 'api_finish_auto_export') return { state: 'failed', reason: opts?.headers['x-meetily-error'] };
    if (n++ === 0) return { state: 'failed', reason: 'read' };
    if (n === 2) return { state: 'ready', job };
    throw new Error('private');
  });
  await runner.wake();
  runner.stop();
  expect(errors).toEqual(['read', 'render', 'database']);
  expect(n).toBe(3);
});

test('a rejected binary transfer reports the ticket once with no document retry', async () => {
  let claims = 0;
  const attempts: unknown[] = [];
  const failures: string[] = [];
  transport((cmd, args, opts) => {
    if (cmd === 'api_next_auto_export') return ++claims === 1 ? { state: 'ready', job } : { state: 'idle' };
    attempts.push({ args, headers: opts?.headers });
    if (args instanceof Uint8Array) throw new Error('transport rejected');
    return { state: 'failed', reason: 'render' };
  });
  const bytes = new Uint8Array([1, 2, 3]);
  const runner = createAutoExportRunner(reason => failures.push(reason), async () => ({ bytes }));
  await runner.wake();
  runner.stop();
  expect(attempts).toEqual([
    { args: bytes, headers: { 'x-meetily-ticket': 'first' } },
    { args: {}, headers: { 'x-meetily-ticket': 'first', 'x-meetily-error': 'render' } },
  ]);
  expect(failures).toEqual(['render']);
  expect(claims).toBe(2);
});

test('a lost IPC response is recovered on focus without a loop or interrupting an active worker', async () => {
  const claims: unknown[] = [];
  const failures: string[] = [];
  const runner = createAutoExportRunner(reason => failures.push(reason), async () => {
    await runner.resume();
    return { bytes: new TextEncoder().encode('# Resume') };
  });
  transport((cmd, args) => {
    if (cmd === 'api_finish_auto_export') return { state: 'saved' };
    claims.push(args);
    if (claims.length === 1) throw new Error('lost claim');
    if (claims.length === 3) return { state: 'ready', job };
    return { state: 'idle' };
  });
  await runner.wake();
  await runner.wake();
  await runner.resume();
  runner.stop();
  expect(claims).toEqual([{ recover: true }, { recover: false }, { recover: true }, { recover: false }]);
  expect(failures).toEqual(['database']);
});
