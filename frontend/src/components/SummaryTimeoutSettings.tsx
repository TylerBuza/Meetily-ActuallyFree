'use client';

import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Button } from '@/components/ui/button';

type Timeout = { minutes: number } | 'unlimited';
type Mode = 'default' | 'custom' | 'unlimited';

export function SummaryTimeoutSettings() {
  const [saved, setSaved] = useState<Timeout | null>(null);
  const [mode, setMode] = useState<Mode>('default');
  const [minutes, setMinutes] = useState('5');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let disposed = false;
    setError('');
    void invoke<Timeout>('api_get_summary_timeout').then((value) => {
      if (disposed) return;
      setMode(value === 'unlimited' ? 'unlimited' : value.minutes === 5 ? 'default' : 'custom');
      if (value !== 'unlimited') setMinutes(String(value.minutes));
      setSaved(value);
    }).catch(() => {
      if (!disposed) setError('Could not load the saved timeout.');
    });
    return () => { disposed = true; };
  }, [reload]);

  const invalid = mode === 'custom' && (!/^\d+$/.test(minutes) || Number(minutes) < 1 || Number(minutes) > 1440);
  const draft: Timeout = mode === 'unlimited' ? 'unlimited' : { minutes: mode === 'default' ? 5 : Number(minutes) };
  const changed = draft === 'unlimited' ? saved !== draft : saved === 'unlimited' || saved?.minutes !== draft.minutes;
  const save = async () => {
    if (invalid || !saved || !changed || saving) return;
    setSaving(true);
    setError('');
    try {
      await invoke('api_save_summary_timeout', { timeout: draft });
      setSaved(draft);
    } catch {
      setError('Could not save the timeout. Your previous setting still applies.');
    } finally {
      setSaving(false);
    }
  };

  const field = 'h-9 rounded-lg border border-af-border bg-af-panel px-3 text-sm text-af-text focus-visible:outline-af-accent';
  return (
    <section className="rounded-2xl border border-af-border bg-af-panel-2/40 p-5">
      <h3 className="text-[15px] font-semibold text-af-text">Summary request timeout</h3>
      <p className="mt-0.5 text-[13px] leading-relaxed text-af-text-3">
        Applies to each summary and translation request for all meetings, starting with the next run.
        Covers cloud APIs (including Claude), custom OpenAI-compatible servers and Ollama.
        Built-in AI, Claude Code CLI, Ask AI and connection checks use their own limits.
      </p>
      {saved ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <select aria-label="Summary request timeout" className={field} value={mode} disabled={saving}
            onChange={(e) => { setMode(e.target.value as Mode); setError(''); }}>
            <option value="default">5 minutes (default)</option>
            <option value="custom">Custom duration</option>
            <option value="unlimited">No timeout</option>
          </select>
          {mode === 'custom' && (
            <label className="flex items-center gap-2 text-sm text-af-text-2">
              <input className={`${field} w-24`} inputMode="numeric" value={minutes} disabled={saving}
                aria-invalid={invalid} aria-describedby="summary-minutes-help"
                onChange={(e) => { setMinutes(e.target.value); setError(''); }} />
              minutes
            </label>
          )}
          <Button size="sm" loading={saving} disabled={!changed || invalid} onClick={save}>Save timeout</Button>
          <span role="status" className="text-xs text-af-text-3">
            Saved: {saved === 'unlimited' ? 'No timeout' : `${saved.minutes} minute${saved.minutes === 1 ? '' : 's'}`}
          </span>
        </div>
      ) : error ? (
        <Button variant="secondary" className="mt-3" size="sm" onClick={() => setReload((n) => n + 1)}>Retry</Button>
      ) : <p role="status" className="mt-3 text-sm text-af-text-3">Loading timeout…</p>}
      {mode === 'custom' && (
        <p id="summary-minutes-help" className={`mt-2 text-xs ${invalid ? 'text-af-danger' : 'text-af-text-3'}`}>
          Enter a whole number from 1 to 1440.
        </p>
      )}
      {mode === 'unlimited' && (
        <p className="mt-2 text-[13px] text-af-text-2">
          Meetily waits until the request finishes or you press Stop. Provider and proxy limits still apply.
        </p>
      )}
      {error && <p role="alert" className="mt-2 text-[13px] text-af-danger">{error}</p>}
    </section>
  );
}
