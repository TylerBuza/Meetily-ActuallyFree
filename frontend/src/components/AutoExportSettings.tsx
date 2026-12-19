'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { FolderOpen } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { AUTO_EXPORT_CHANGED, exportFailure, type AutoExportSettings as Settings } from '@/lib/auto-export';
import type { ExportFormat } from '@/lib/exportSummary';

type Choice = { id: string; folder: string };
type Operation = 'choose' | 'save' | 'disable' | 'retry';

const field = 'h-9 min-w-0 rounded-lg border border-af-border bg-af-panel px-3 text-sm text-af-text focus-visible:outline-af-accent';

function example(pattern: string, format: ExportFormat): string | null {
  const tokens: Record<string, string> = { date: '2026-09-14', time: '14-30-00', title: 'Design review' };
  const name = pattern.trim();
  if (!name || new TextEncoder().encode(name).length > 96) return null;
  const preview = name.replace(/\{(date|time|title)\}/g, (match, token: string) => {
    const value = tokens[token];
    delete tokens[token];
    return value ?? match;
  });
  if (/[^\p{L}\p{N} _()[\]-]/u.test(preview)) return null;
  return `${preview}~1a2b3c4d5e6f.${format === 'markdown' ? 'md' : format}`;
}

export function AutoExportSettings() {
  const [saved, setSaved] = useState<Settings | null>(null);
  const [format, setFormat] = useState<ExportFormat>('markdown');
  const [pattern, setPattern] = useState('');
  const [choice, setChoice] = useState<Choice | null>(null);
  const [busy, setBusy] = useState<Operation | null>(null);
  const [error, setError] = useState('');
  const [readFailed, setReadFailed] = useState(false);
  const version = useRef(-1);
  const request = useRef(0);
  const operationId = useRef(0);

  const refresh = useCallback(async () => {
    const id = ++request.current;
    try {
      const value = await invoke<Settings>('api_get_auto_export');
      if (id !== request.current || value.version < version.current) return;
      setSaved(value);
      setReadFailed(false);
      // Finishing an export updates the error count. Keep an unsaved folder
      // choice or filename draft until the settings themselves change.
      if (value.version !== version.current) {
        version.current = value.version;
        setFormat(value.format);
        setPattern(value.pattern);
        setChoice(null);
      }
    } catch {
      if (id === request.current) setReadFailed(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const subscription = listen(AUTO_EXPORT_CHANGED, refresh).catch(() => undefined);
    window.addEventListener('focus', refresh);
    if (typeof document !== 'undefined' && window.location.hash === '#auto-export') {
      document.getElementById('auto-export')?.scrollIntoView();
    }
    return () => {
      ++request.current;
      ++operationId.current;
      window.removeEventListener('focus', refresh);
      void subscription.then(unlisten => unlisten?.()).catch(() => {});
    };
  }, [refresh]);

  const folder = choice?.folder ?? saved?.folder;
  const preview = example(pattern, format);
  const changed = !!saved && (!!choice || pattern.trim() !== saved.pattern || format !== saved.format);

  const discard = () => {
    if (!saved) return;
    setChoice(null);
    setFormat(saved.format);
    setPattern(saved.pattern);
    setError('');
  };

  const run = async (operation: Operation) => {
    // A probe of a new folder can hang. Keep the saved grant revocable and
    // ignore the old operation's reply once Turn off takes precedence.
    if (!saved || (busy && (operation !== 'disable' || busy === 'disable'))) return;
    if (operation === 'save' && (!folder || !preview || !changed)) return;
    const id = ++operationId.current;
    setError('');
    setBusy(operation);
    try {
      if (operation === 'choose') {
        const picked = await invoke<Choice | null>('api_select_auto_export_folder');
        if (picked && id === operationId.current) setChoice(picked);
        return;
      }
      if (operation === 'retry') {
        await invoke('api_retry_auto_exports');
      } else {
        const change = operation === 'disable'
          ? { enabled: false, version: saved.version }
          : { enabled: true, version: saved.version, selection: choice?.id, format, pattern: pattern.trim() };
        await invoke('api_save_auto_export', { change });
      }
      if (id === operationId.current) await refresh();
    } catch (reason) {
      if (id !== operationId.current) return;
      if (operation === 'disable') setError('Could not turn off automatic export. It may still be on. Please retry.');
      else if (operation === 'choose') setError('Could not choose that folder. Try an accessible folder.');
      else if (operation === 'retry') setError('Could not retry automatic export. Please try again.');
      else setError(`Could not save changes. ${exportFailure(reason)}`);
      await refresh();
    } finally {
      if (id === operationId.current) setBusy(null);
    }
  };

  return (
    <section id="auto-export" className="min-w-0 space-y-3 rounded-2xl border border-af-border bg-af-panel-2/40 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[15px] font-semibold text-af-text">
          Automatic export
          {saved && !readFailed && <span role="status" className="ml-2 text-xs font-medium text-af-text-3">{saved.enabled ? 'On' : 'Off'}</span>}
        </h3>
        {saved?.enabled && (
          <Button size="sm" variant="secondary" disabled={busy === 'disable'} loading={busy === 'disable'} onClick={() => run('disable')}>
            Turn off
          </Button>
        )}
      </div>
      <p className="text-[13px] leading-relaxed text-af-text-2">
        Save the transcript and AI summary in one file per recording or import. Meetily updates it after edits.
        Older meetings are included when you rename them, change their transcript text, retranscribe them, or save or regenerate their summaries.
      </p>
      {readFailed ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-[13px] text-af-danger">
          Could not verify the current settings.
          <Button size="sm" variant="secondary" disabled={!!busy} onClick={refresh}>Reload settings</Button>
        </div>
      ) : !saved ? <p role="status" className="text-sm text-af-text-3">Loading automatic export…</p> : (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <Button size="sm" variant="secondary" disabled={!!busy} loading={busy === 'choose'} onClick={() => run('choose')}>
              <FolderOpen aria-hidden />{folder ? 'Change folder' : 'Choose folder'}
            </Button>
            <span className="min-w-0 flex-1 basis-48 break-all text-[13px] text-af-text-2">
              {folder ?? (saved.enabled ? 'Choose the export folder again.' : 'No folder selected')}
            </span>
          </div>
          {choice && saved.enabled && saved.folder && (
            <p className="break-all text-xs text-af-text-3">Until you save: {saved.folder}</p>
          )}
          <div className="flex flex-wrap gap-3">
            <label className="flex min-w-0 flex-col gap-1.5 text-[13px] font-medium text-af-text">
              File format
              <select className={field} value={format} disabled={!!busy} onChange={e => setFormat(e.target.value as ExportFormat)}>
                <option value="markdown">Markdown (.md)</option>
                <option value="pdf">PDF (.pdf)</option>
                <option value="docx">Word (.docx)</option>
                <option value="txt">Text (.txt)</option>
                <option value="json">JSON (.json)</option>
              </select>
            </label>
            <label className="flex min-w-0 flex-1 basis-60 flex-col gap-1.5 text-[13px] font-medium text-af-text">
              Filename pattern
              <input className={`${field} w-full`} value={pattern} disabled={!!busy} aria-invalid={!preview}
                aria-describedby="auto-export-help auto-export-example" onChange={e => setPattern(e.target.value)} />
            </label>
          </div>
          <div className="space-y-1 text-xs leading-relaxed text-af-text-3">
            <p id="auto-export-help">
              Use {'{date}'}, {'{time}'} and {'{title}'} once each or leave them out. Add a prefix or suffix.
              Meetily uses the local start time. Existing files keep their original names and short IDs.
            </p>
            <p id="auto-export-example" className={preview ? 'break-all font-mono text-af-text-2' : 'text-af-danger'}>
              {preview ?? 'Use a short pattern with letters, numbers, spaces, - _ ( ) [ ] and the fields above.'}
            </p>
            {format === 'pdf' && <p>PDF supports Western European text. For other scripts choose Markdown or Word.</p>}
          </div>
          <p className="text-[13px] leading-relaxed text-af-text-2">
            Files include speaker names and are unencrypted. Anyone with access to the folder or its synced copies can read them.
            Turning this off cancels queued exports. A write already in progress can still finish.
            Turning this off or deleting a meeting leaves exported files in place.
          </p>
          {saved.enabled && changed && (
            <p className="text-[13px] text-af-text-2">
              Saving applies these choices to pending and failed exports too. Changing format creates a separate file.
            </p>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <Button size="sm" disabled={!!busy || !folder || !preview || !changed} loading={busy === 'save'} onClick={() => run('save')}>
              {saved.enabled ? 'Save changes' : 'Turn on automatic export'}
            </Button>
            {changed && <Button size="sm" variant="secondary" disabled={!!busy} onClick={discard}>
              Discard changes
            </Button>}
            {saved.enabled && <span role="status" className="text-xs text-af-text-3">
              {saved.pending ? `${saved.pending} pending` : saved.failed ? '' : 'No pending exports'}
            </span>}
          </div>
          {(saved.failed > 0 || saved.pending > 0) && (
            <div className="space-y-2">
              {saved.failed > 0 && <p role="alert" className="break-words text-[13px] text-af-danger">
                {saved.failed} failed. {saved.failedFile || saved.failedMeeting} · {exportFailure(saved.failure)}
              </p>}
              <Button variant="secondary" size="sm" disabled={!!busy || changed} loading={busy === 'retry'} onClick={() => run('retry')}>
                Retry exports
              </Button>
            </div>
          )}
        </>
      )}
      {error && <p role="alert" className="text-[13px] text-af-danger">{error}</p>}
    </section>
  );
}
