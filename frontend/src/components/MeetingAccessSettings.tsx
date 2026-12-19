'use client';

import { invoke } from '@tauri-apps/api/core';
import { Copy, ShieldCheck } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { fieldClass, Input } from '@/components/ui/input';
import { useI18n, type Locale, type MessageKey } from '@/i18n';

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

function date(value: string | number, locale: Locale) {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toLocaleString(locale === 'zh-CN' ? locale : undefined);
}

function MeetingTitle({ title, createdAt }: Pick<Shared, 'title' | 'createdAt'>) {
  const { t, locale } = useI18n();
  return (
    <span className="min-w-0">
      <bdi className="block break-words font-medium text-af-text [overflow-wrap:anywhere]">
        {title === null ? t('access.unavailable') : title || t('common.untitledMeeting')}
      </bdi>
      {createdAt && <span className="text-xs text-af-text-3">{date(createdAt, locale)}</span>}
    </span>
  );
}

function Scope({ meetings }: { meetings: Shared[] }) {
  const { t } = useI18n();
  return (
    <ul className="divide-y divide-af-border" aria-label={t('access.permissions')}>
      {meetings.map((meeting, index) => (
        <li key={index} className="py-3">
          <MeetingTitle {...meeting} />
          <p className="mt-1 text-[13px] text-af-text-2">
            {t(!meeting.transcript ? 'access.titleOnly' : meeting.speakers ? 'access.withSpeakers' : 'access.withoutSpeakers')}
          </p>
        </li>
      ))}
    </ul>
  );
}

function MeetingPicker({ selected, onChange }: { selected: Selected[]; onChange: (next: Selected[]) => void }) {
  const { t } = useI18n();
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
      <h3 className="text-base font-semibold text-af-text">{t('access.pickerTitle', { count: selected.length })}</h3>
      <p>{t('access.pickerDescription')}</p>
      <form className="flex gap-2" onSubmit={event => {
        event.preventDefault();
        setRequest({ query, offset: 0 });
      }}>
        <Input type="search" aria-label={t('access.search')} placeholder={t('access.search')} maxLength={128}
          value={query} onChange={event => setQuery(event.target.value)} />
        <Button variant="secondary" type="submit">{t('common.search')}</Button>
      </form>
      {page === undefined && <p role="status">{t('access.loading')}</p>}
      {page === null && <p role="alert" className="text-af-danger">{t('access.loadFailed')}</p>}
      {page && (
        <>
          {!page.meetings.length && <p>{t('access.noResults')}</p>}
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
                      <legend className="sr-only">{t('access.additionalFields', { title: meeting.title })}</legend>
                      <label className="flex items-start gap-2">
                        <input className={check} type="checkbox" checked={item.transcript}
                          onChange={() => change(item, { transcript: !item.transcript, speakers: false })} />
                        {t('access.transcript')}
                      </label>
                      <label className="flex items-start gap-2">
                        <input className={check} type="checkbox" checked={item.speakers} disabled={!item.transcript}
                          onChange={() => change(item, { transcript: item.transcript, speakers: !item.speakers })} />
                        {t('access.speakers')}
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
                onClick={() => setRequest({ ...request, offset: Math.max(0, request.offset - 20) })}>{t('common.previous')}</Button>
              <Button size="sm" variant="secondary" disabled={page.nextOffset === null}
                onClick={() => setRequest({ ...request, offset: page.nextOffset ?? 0 })}>{t('common.next')}</Button>
            </div>
          )}
        </>
      )}
    </>
  );
}

export function MeetingAccessSettings() {
  const { t, locale } = useI18n();
  const [status, setStatus] = useState<Status | null>();
  const [appImage, setAppImage] = useState(false);
  const [step, setStep] = useState<'off' | 'choose' | { reviewRevision: string }>('off');
  const [selected, setSelected] = useState<Selected[]>([]);
  const [minutes, setMinutes] = useState(15);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<MessageKey | null>(null);
  const [copy, setCopy] = useState<'none' | 'ready' | 'copying' | 'copied' | 'failed'>('none');
  // The bearer never enters rendered text, app settings, logs or storage.
  // Dispose of it on navigation, successful copy, timeout or revocation.
  const config = useRef<PrivateCopy | null>(null);
  const generation = useRef(0);
  const canCopy = typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function';

  async function refresh() {
    const request = ++generation.current;
    setProblem(null);
    setStatus(undefined);
    try {
      const latest = await invoke<SettingsStatus>('mcp_access_status');
      if (request !== generation.current) return;
      setAppImage(latest.appImage);
      setStatus(latest.status);
    } catch {
      if (request === generation.current) setProblem('access.statusFailed');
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
    setProblem(null);
    setSelected([]);
    setMinutes(15);
    setConsent(false);
    setStep('off');
  }

  async function review() {
    if (busy || appImage || !selected.length) return;
    const request = ++generation.current;
    setBusy(true);
    setProblem(null);
    setConsent(false);
    try {
      // Native code checks turn identities. Only the opaque revision comes
      // back; Settings never requests the transcript or the speaker labels.
      const reviewRevision = await invoke<string>('mcp_access_review', { meetings: selected.map(permission) });
      if (request === generation.current) setStep({ reviewRevision });
    } catch (error) {
      if (request !== generation.current) return;
      setProblem(error === 'changed' ? 'access.selectionChanged' : 'access.readFailed');
    } finally {
      if (request === generation.current) setBusy(false);
    }
  }

  async function approve() {
    if (busy || appImage || typeof step !== 'object' || !consent || !selected.length || !canCopy) return;
    const request = ++generation.current;
    setBusy(true);
    setProblem(null);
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
        setProblem(error === 'changed' ? 'access.reviewChanged' : 'access.readFailed');
        return;
      }
      reset();
      // Approval may have committed before a lost IPC reply. Never assume
      // it is off, and never automatically reissue a missing credential.
      await refresh();
      setProblem(error === 'profile' ? 'access.profileFailed' : 'access.setupFailed');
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
      setProblem('access.revokeFailed');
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
    setProblem(null);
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
      {t(status?.expired ? 'access.clear' : 'access.revoke')}
    </Button>
  );
  return (
    <section className="space-y-4 text-sm leading-relaxed text-af-text-2" aria-label={t('access.title')}>
      {problem && <p role="alert" className="rounded-lg bg-af-danger/10 p-3 text-af-text">{t(problem)}</p>}
      {appImage && <p role="status" className={box}>{t('access.appImage')}</p>}
      {status === undefined && (problem ? (
        <div className="flex flex-wrap gap-2">
          {disable}<Button variant="secondary" disabled={busy} onClick={() => void refresh()}>{t('access.checkAgain')}</Button>
        </div>
      ) : <p role="status">{t('access.checking')}</p>)}
      {status && (
        <div className={box}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-base font-semibold text-af-text">{t(status.expired ? 'access.expired' : 'access.active', { time: date(status.expiresAt * 1000, locale) })}</h3>
            {disable}
          </div>
          <p>{t(status.expired ? 'access.expiredDescription' : 'access.activeDescription')}</p>
          {!status.expired && copy !== 'none' && (
            <div className="space-y-3 rounded-xl border border-af-border bg-af-panel p-4">
              <h4 className="font-semibold text-af-text">{t('access.connect')}</h4>
              <p>{t('access.configIntro')}<code>mcpServers</code>{t('access.configExisting')}<code>meetily</code>{t('access.configUnder')}<code>mcpServers</code>{t('access.configWarning')}</p>
              <p>{t('access.clipboard')}</p>
              {copy === 'copied' ? <p role="status" className="font-medium text-af-text">{t('access.copied')}</p> : (
                <>
                  <p>{t('access.copyWindow')}</p>
                  {copy === 'failed' && <p role="alert" className="text-af-danger">{t('access.copyFailed')}</p>}
                  <Button variant="secondary" loading={copy === 'copying'} onClick={() => void copyConfig()}><Copy />{t('access.copy')}</Button>
                </>
              )}
            </div>
          )}
          {!appImage && !status.expired && copy === 'none' && <p>{t('access.setupAgain')}</p>}
          <Scope meetings={status.meetings} />
        </div>
      )}
      {status === null && step === 'off' && (
        <div className={box}>
          <h3 className="flex items-center gap-2 text-base font-semibold text-af-text"><ShieldCheck className="size-5 text-af-accent" />{t('access.off')}</h3>
          <p>{t('access.local')}</p>
          <p>{t('access.scope')}</p>
          <p>{t('access.forwarding')}</p>
          {!appImage && !canCopy && <p role="alert">{t('access.noClipboard')}</p>}
          {!appImage && <Button disabled={busy || !canCopy} onClick={() => { setProblem(null); setStep('choose'); }}>{t('access.select')}</Button>}
        </div>
      )}
      {status === null && step === 'choose' && (
        <div className={box}>
          <fieldset className="min-w-0 space-y-4" disabled={busy}>
            <MeetingPicker selected={selected} onChange={setSelected} />
          </fieldset>
          <div className="flex flex-wrap gap-2">
            <Button disabled={!selected.length} loading={busy} onClick={() => void review()}>{t('access.review', { count: selected.length })}</Button>
            <Button variant="secondary" disabled={busy} onClick={reset}>{t('common.cancel')}</Button>
          </div>
        </div>
      )}
      {status === null && typeof step === 'object' && (
        <div className={box}>
          <h3 className="text-base font-semibold text-af-text">{t('access.reviewTitle')}</h3>
          <Scope meetings={selected} />
          <label className="flex flex-wrap items-center gap-3">
            {t('access.duration')}
            <select className={`${fieldClass} max-w-44`} disabled={busy} value={minutes}
              onChange={event => { setMinutes(Number(event.target.value)); setConsent(false); }}>
              <option value={15}>{t('access.minutes15')}</option><option value={60}>{t('access.hour1')}</option><option value={240}>{t('access.hours4')}</option>
            </select>
          </label>
          <p>{t('access.reviewDuration')}</p>
          <p>{t('access.reviewScope')}</p>
          <label className="flex items-start gap-3 rounded-lg bg-af-warning/10 p-3 text-af-text">
            <input type="checkbox" className={check} checked={consent} disabled={busy} onChange={event => setConsent(event.target.checked)} />
            {t('access.consent')}
          </label>
          <div className="flex flex-wrap gap-2">
            <Button disabled={!consent || !canCopy} loading={busy} onClick={() => void approve()}>{t('access.allow')}</Button>
            <Button variant="secondary" disabled={busy} onClick={() => setStep('choose')}>{t('common.back')}</Button>
            <Button variant="ghost" disabled={busy} onClick={reset}>{t('common.cancel')}</Button>
          </div>
        </div>
      )}
    </section>
  );
}
