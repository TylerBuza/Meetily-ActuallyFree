'use client';

import { invoke } from '@tauri-apps/api/core';
import { Copy, ShieldCheck } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { fieldClass, Input } from '@/components/ui/input';

type Meeting = { id: string; revision: string; title: string; createdAt: string };
type Fields = { transcript: boolean; speakers: boolean };
type Selected = Meeting & Fields;
type Shared = Fields & { title: string | null; createdAt: string | null };
type Status = { expiresAt: number; expired: boolean; meetings: Shared[] };
type SettingsStatus = { appImage: boolean; status: Status | null };
type Page = { meetings: Meeting[]; nextOffset: number | null };
type Setup = { status: Status; config: string };
type PrivateCopy = { json: string; until: number; copying: boolean };
const COPY_WINDOW_MS = 120_000;
const box = 'space-y-4 rounded-2xl border border-af-border bg-af-panel-2/40 p-5';
const check = 'mt-0.5 size-4 shrink-0 cursor-pointer accent-af-accent disabled:cursor-default disabled:opacity-50';
const permission = ({ id, revision, transcript, speakers }: Selected) => ({ id, revision, transcript, speakers });
const readProblem = 'Could not read the selected meetings within the server limits. Check the database or choose fewer transcripts.';

function date(value: string | number) {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toLocaleString();
}

function MeetingTitle({ title, createdAt }: Pick<Shared, 'title' | 'createdAt'>) {
  return (
    <span className="min-w-0">
      <bdi className="block break-words font-medium text-af-text [overflow-wrap:anywhere]">
        {title === null ? 'No longer available' : title || 'Untitled meeting'}
      </bdi>
      {createdAt && <span className="text-xs text-af-text-3">{date(createdAt)}</span>}
    </span>
  );
}

function Scope({ meetings }: { meetings: Shared[] }) {
  return (
    <ul className="divide-y divide-af-border" aria-label="Meeting permissions">
      {meetings.map((meeting, index) => (
        <li key={index} className="py-3">
          <MeetingTitle {...meeting} />
          <p className="mt-1 text-[13px] text-af-text-2">
            {meeting.transcript
              ? `Title, date and time, full transcript, recording times and segment count${meeting.speakers ? ', including speaker labels' : ', without speaker labels'}`
              : 'Title, date and time only'}
          </p>
        </li>
      ))}
    </ul>
  );
}

function MeetingPicker({ selected, onChange }: { selected: Selected[]; onChange: (next: Selected[]) => void }) {
  const [query, setQuery] = useState('');
  const [request, setRequest] = useState({ query: '', offset: 0 });
  const [page, setPage] = useState<Page | null>();
  useEffect(() => {
    let live = true;
    setPage(undefined);
    invoke<Page>('mcp_access_meetings', request)
      .then(result => { if (live) setPage(result); })
      .catch(() => { if (live) setPage(null); });
    return () => { live = false; };
  }, [request]);

  const change = (meeting: Meeting, fields?: Fields) => {
    if (!fields) return onChange(selected.filter(item => item.id !== meeting.id));
    const next = { ...meeting, ...fields };
    onChange(selected.some(item => item.id === meeting.id)
      ? selected.map(item => item.id === meeting.id ? next : item)
      : [...selected, next]);
  };

  return (
    <>
      <h3 className="text-base font-semibold text-af-text">Select meetings · {selected.length} of 20</h3>
      <p>Each selection shares its title, date and time. You can also allow the full transcript and speaker labels for individual meetings.</p>
      <form className="flex gap-2" onSubmit={event => {
        event.preventDefault();
        setRequest({ query, offset: 0 });
      }}>
        <Input type="search" aria-label="Search saved titles" placeholder="Search saved titles" maxLength={128}
          value={query} onChange={event => setQuery(event.target.value)} />
        <Button variant="secondary" type="submit">Search</Button>
      </form>
      {page === undefined && <p role="status">Loading meetings…</p>}
      {page === null && <p role="alert" className="text-af-danger">Could not read meetings. Try searching again.</p>}
      {page && (
        <>
          {!page.meetings.length && <p>No matching meetings.</p>}
          <ul className="max-h-80 divide-y divide-af-border overflow-y-auto pr-2">
            {page.meetings.map(meeting => {
              const item = selected.find(entry => entry.id === meeting.id);
              return (
                <li key={meeting.id} className="space-y-2 py-3">
                  <label className="flex items-start gap-3">
                    <input className={check} type="checkbox" checked={!!item} disabled={!item && selected.length >= 20}
                      onChange={() => change(meeting, item ? undefined : { transcript: false, speakers: false })} />
                    <MeetingTitle {...meeting} />
                  </label>
                  {item && (
                    <fieldset className="ml-7 space-y-2 text-[13px]">
                      <legend className="sr-only">Additional fields for {meeting.title}</legend>
                      <label className="flex items-start gap-2">
                        <input className={check} type="checkbox" checked={item.transcript}
                          onChange={() => change(item, { transcript: !item.transcript, speakers: false })} />
                        Full transcript, recording times and segment count
                      </label>
                      <label className="flex items-start gap-2">
                        <input className={check} type="checkbox" checked={item.speakers} disabled={!item.transcript}
                          onChange={() => change(item, { transcript: item.transcript, speakers: !item.speakers })} />
                        Speaker labels, which can include real names
                      </label>
                    </fieldset>
                  )}
                </li>
              );
            })}
          </ul>
          {(request.offset > 0 || page.nextOffset !== null) && (
            <div className="flex gap-2">
              <Button size="sm" variant="secondary" disabled={!request.offset}
                onClick={() => setRequest({ ...request, offset: Math.max(0, request.offset - 20) })}>Previous</Button>
              <Button size="sm" variant="secondary" disabled={page.nextOffset === null}
                onClick={() => setRequest({ ...request, offset: page.nextOffset ?? 0 })}>Next</Button>
            </div>
          )}
        </>
      )}
    </>
  );
}

export function MeetingAccessSettings() {
  const [status, setStatus] = useState<Status | null>();
  const [appImage, setAppImage] = useState(false);
  const [step, setStep] = useState<'off' | 'choose' | { reviewRevision: string }>('off');
  const [selected, setSelected] = useState<Selected[]>([]);
  const [minutes, setMinutes] = useState(15);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [copy, setCopy] = useState<'none' | 'ready' | 'copying' | 'copied' | 'failed'>('none');
  // The bearer never enters rendered text, app settings, logs or storage.
  // Dispose of it on navigation, successful copy, timeout or revocation.
  const config = useRef<PrivateCopy | null>(null);
  const generation = useRef(0);
  const canCopy = typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function';

  async function refresh() {
    const request = ++generation.current;
    setProblem('');
    setStatus(undefined);
    try {
      const latest = await invoke<SettingsStatus>('mcp_access_status');
      if (request !== generation.current) return;
      setAppImage(latest.appImage);
      setStatus(latest.status);
    } catch {
      if (request === generation.current) setProblem('Could not check access. Revoke it here to make sure it is off.');
    }
  }
  useEffect(() => {
    void refresh();
    return () => { ++generation.current; config.current = null; };
  }, []);

  useEffect(() => {
    if (!status || status.expired) return;
    const timer = window.setTimeout(() => {
      config.current = null;
      setCopy('none');
      setStatus({ ...status, expired: true });
    }, Math.max(0, status.expiresAt * 1000 - Date.now()));
    return () => window.clearTimeout(timer);
  }, [status]);

  useEffect(() => {
    if (!status || !config.current) return;
    const timer = window.setTimeout(() => {
      config.current = null;
      setCopy('none');
    }, COPY_WINDOW_MS);
    return () => window.clearTimeout(timer);
  }, [status]);

  function reset() {
    setProblem('');
    setSelected([]);
    setMinutes(15);
    setConsent(false);
    setStep('off');
  }

  async function review() {
    if (busy || appImage || !selected.length) return;
    const request = ++generation.current;
    setBusy(true);
    setProblem('');
    setConsent(false);
    try {
      // Native code checks turn identities. Only the opaque revision comes
      // back; Settings never requests the transcript or the speaker labels.
      const reviewRevision = await invoke<string>('mcp_access_review', { meetings: selected.map(permission) });
      if (request === generation.current) setStep({ reviewRevision });
    } catch (error) {
      if (request !== generation.current) return;
      setProblem(error === 'changed' ? 'A selected meeting changed. Search again and reselect it, or cancel to start over.' : readProblem);
    } finally {
      if (request === generation.current) setBusy(false);
    }
  }

  async function approve() {
    if (busy || appImage || typeof step !== 'object' || !consent || !selected.length || !canCopy) return;
    const request = ++generation.current;
    setBusy(true);
    setProblem('');
    try {
      const setup = await invoke<Setup>('mcp_access_approve', { approval: {
        minutes, acknowledged: true, reviewRevision: step.reviewRevision,
        meetings: selected.map(permission),
      } });
      if (request !== generation.current) return;
      config.current = { json: setup.config, until: Date.now() + COPY_WINDOW_MS, copying: false };
      setCopy('ready');
      setStatus(setup.status);
      reset();
    } catch (error) {
      if (request !== generation.current) return;
      if (error === 'changed' || error === 'database') {
        // These native checks fail before publication. Preserve the choices,
        // but discard both the reviewed revision and the acknowledgement.
        setStep('choose');
        setConsent(false);
        setProblem(error === 'changed' ? 'A selected meeting or transcript changed. Review access again before allowing it.' : readProblem);
        return;
      }
      reset();
      // Approval may have committed before a lost IPC reply. Never assume
      // it is off, and never automatically reissue a missing credential.
      await refresh();
      setProblem(error === 'profile' ? 'Setup needs a stable desktop executable and a writable local profile.'
        : 'Could not confirm setup. Check access before trying again.');
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    ++generation.current;
    config.current = null;
    setCopy('none');
    setBusy(true);
    try {
      await invoke('mcp_access_revoke');
      reset();
      // If the initial status failed, learn launcher support before setup.
      if (status === undefined) await refresh();
      else setStatus(null);
    } catch {
      setProblem('Could not revoke access. It may still be active. Close the client and retry.');
    } finally {
      setBusy(false);
    }
  }

  async function copyConfig() {
    const pending = config.current;
    if (!pending || pending.copying || !status) return;
    // A hidden WebView can suspend timers. Check both deadlines on the
    // actual user gesture, and permit only one clipboard write at a time.
    if (Math.min(pending.until, status.expiresAt * 1000) <= Date.now()) {
      config.current = null;
      setCopy('none');
      return;
    }
    pending.copying = true;
    setCopy('copying');
    setProblem('');
    try {
      await navigator.clipboard.writeText(pending.json);
      if (pending !== config.current) return;
      config.current = null;
      setCopy('copied');
    } catch {
      if (pending !== config.current) return;
      pending.copying = false;
      setCopy('failed');
    }
  }

  const disable = (
    <Button variant="danger" disabled={busy} onClick={() => void revoke()}>
      {status?.expired ? 'Clear expired access' : 'Disable and revoke'}
    </Button>
  );
  return (
    <section className="space-y-4 text-sm leading-relaxed text-af-text-2" aria-label="Assistant access">
      {problem && <p role="alert" className="rounded-lg bg-af-danger/10 p-3 text-af-text">{problem}</p>}
      {appImage && <p role="status" className={box}>AppImage cannot set up new access because its executable path changes. Use an installed Linux package for setup. You can still revoke existing access here.</p>}
      {status === undefined && (problem ? (
        <div className="flex flex-wrap gap-2">
          {disable}<Button variant="secondary" disabled={busy} onClick={() => void refresh()}>Check again</Button>
        </div>
      ) : <p role="status">Checking access…</p>)}
      {status && (
        <div className={box}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-base font-semibold text-af-text">{status.expired ? 'Expired' : 'On until'} {date(status.expiresAt * 1000)}</h3>
            {disable}
          </div>
          {!status.expired && <p>Access stays on after quitting Meetily. Revoking stops future reads. The client can keep data it already received.</p>}
          {status.expired && <p>Remove the Meetily entry from your client’s configuration and clear this permission before setting up again.</p>}
          {!status.expired && copy !== 'none' && (
            <div className="space-y-3 rounded-xl border border-af-border bg-af-panel p-4">
              <h4 className="font-semibold text-af-text">Connect one local client</h4>
              <p>The JSON includes <code>mcpServers</code>. In an existing private client configuration, add only its <code>meetily</code> entry under <code>mcpServers</code>. Restart the client. Anyone with the JSON can use this access.</p>
              <p>Copying puts a secret on your clipboard. Clipboard history and sync can retain it. Clear them after pasting. Keep it out of chats, shared files and screenshots.</p>
              {copy === 'copied' ? <p role="status" className="font-medium text-af-text">Copied once. Revoke and set up again if you lose it.</p> : (
                <>
                  <p>This copy is available for two minutes or until you leave this page.</p>
                  {copy === 'failed' && <p role="alert" className="text-af-danger">Could not copy the private JSON. Check clipboard access and retry.</p>}
                  <Button variant="secondary" loading={copy === 'copying'} onClick={() => void copyConfig()}><Copy />Copy private JSON</Button>
                </>
              )}
            </div>
          )}
          {!appImage && !status.expired && copy === 'none' && <p>To get new setup JSON or change permissions, revoke and set up again.</p>}
          <Scope meetings={status.meetings} />
        </div>
      )}
      {status === null && step === 'off' && (
        <div className={box}>
          <h3 className="flex items-center gap-2 text-base font-semibold text-af-text"><ShieldCheck className="size-5 text-af-accent" />Assistant access is off for this profile</h3>
          <p>Connect one trusted desktop client using local stdio. It starts Meetily’s read-only server when needed. No network port opens.</p>
          <p>Only meetings and fields you approve are available. New meetings, audio, notes, summaries and contacts stay out of scope.</p>
          <p>Your assistant may send results to a cloud model or other tools and keep copies.</p>
          {!appImage && !canCopy && <p role="alert">Setup requires clipboard access to copy private JSON. This window does not support it.</p>}
          {!appImage && <Button disabled={busy || !canCopy} onClick={() => { setProblem(''); setStep('choose'); }}>Select meetings</Button>}
        </div>
      )}
      {status === null && step === 'choose' && (
        <div className={box}>
          <fieldset className="min-w-0 space-y-4" disabled={busy}>
            <MeetingPicker selected={selected} onChange={setSelected} />
          </fieldset>
          <div className="flex flex-wrap gap-2">
            <Button disabled={!selected.length} loading={busy} onClick={() => void review()}>Review access ({selected.length})</Button>
            <Button variant="secondary" disabled={busy} onClick={reset}>Cancel</Button>
          </div>
        </div>
      )}
      {status === null && typeof step === 'object' && (
        <div className={box}>
          <h3 className="text-base font-semibold text-af-text">Review access for one client</h3>
          <Scope meetings={selected} />
          <label className="flex flex-wrap items-center gap-3">
            Allow access for
            <select className={`${fieldClass} max-w-44`} disabled={busy} value={minutes}
              onChange={event => { setMinutes(Number(event.target.value)); setConsent(false); }}>
              <option value={15}>15 minutes</option><option value={60}>1 hour</option><option value={240}>4 hours</option>
            </select>
          </label>
          <p>Access starts on approval and stays on after quitting Meetily. Edits to shared text or labels can be read until access expires or you revoke it here. Names can appear in titles or text even when labels are off.</p>
          <p>Anyone with the setup JSON can read the selected fields. The assistant can keep copies and send them to AI providers or other tools. Revoking stops future reads only.</p>
          <label className="flex items-start gap-3 rounded-lg bg-af-warning/10 p-3 text-af-text">
            <input type="checkbox" className={check} checked={consent} disabled={busy} onChange={event => setConsent(event.target.checked)} />
            I trust this client with the listed fields and understand they may leave my device.
          </label>
          <div className="flex flex-wrap gap-2">
            <Button disabled={!consent || !canCopy} loading={busy} onClick={() => void approve()}>Allow access</Button>
            <Button variant="secondary" disabled={busy} onClick={() => setStep('choose')}>Back</Button>
            <Button variant="ghost" disabled={busy} onClick={reset}>Cancel</Button>
          </div>
        </div>
      )}
    </section>
  );
}
