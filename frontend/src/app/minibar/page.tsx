'use client';

/**
 * Compact recording bar: the entire UI of the frameless `minibar` window.
 *
 * Shown while recording so the user can watch the timer and input levels, and
 * pause or stop, without the full window taking over the screen. It mirrors
 * the record card on the recorder page (same controls, same order) and follows
 * the app theme. No hover tooltips here: the small window clips them.
 *
 * It does not duplicate the stop logic. Rust owns native finalization and
 * emits the completion event that makes the main window save and navigate.
 */

import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { Mic, MicOff, Volume2, VolumeX, Pause, Play, Square, Maximize2, Settings } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useAppTheme } from '@/lib/app-theme';
import { LiveAudioVisualizer } from '@/components/LiveAudioVisualizer';
import { formatClock } from '@/lib/dates';
import { recordingService } from '@/services/recordingService';
import { useI18n, type MessageKey } from '@/i18n';

const MIN_OPACITY = 70;
const MAX_OPACITY = 100;
const OPACITY_STEP = 5;
const OPACITY_STORAGE = 'meetily_compact_bar_opacity';

function validOpacity(value: number) {
  return value >= MIN_OPACITY && value <= MAX_OPACITY && value % OPACITY_STEP === 0;
}

const sideButton =
  'flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-af-panel text-af-text ring-1 ring-inset ring-af-border-strong hover:bg-af-active disabled:opacity-40';

const laneButton = (muted: boolean) =>
  cn(
    'flex h-9 min-w-0 flex-1 items-center rounded-full px-2.5 ring-1 ring-inset transition-colors disabled:opacity-40',
    muted
      ? 'af-minibar-warn text-af-warning ring-af-warning/40'
      : 'bg-af-panel text-af-text-2 ring-af-border-strong hover:bg-af-active hover:text-af-text',
  );

export default function MiniBarPage() {
  const { t } = useI18n();
  // Follow theme changes made in the main window.
  useAppTheme();
  const [elapsed, setElapsed] = useState(0);
  const [isPaused, setIsPaused] = useState(false);
  const [isMicMuted, setIsMicMuted] = useState(false);
  const [isChangingMicMute, setIsChangingMicMute] = useState(false);
  const [isSystemMuted, setIsSystemMuted] = useState(false);
  const [isChangingSystemMute, setIsChangingSystemMute] = useState(false);
  const [advice, setAdvice] = useState<string | null>(null);
  // The main window can mute either lane while a native poll is in flight.
  const muteRevision = useRef({ mic: 0, system: 0 });
  // Once stopping begins the timer freezes, even though the bar stays up
  // until the recording is actually finalised.
  const [isStopping, setIsStopping] = useState(false);
  const gear = useRef<HTMLButtonElement>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [opacity, setOpacity] = useState(MAX_OPACITY);
  const [pinned, setPinned] = useState<boolean | null>(null);
  const [pinBusy, setPinBusy] = useState(false);
  const pinRequest = useRef(false);
  const [settingsError, setSettingsError] = useState<MessageKey | null>(null);

  // The window is transparent; the page must not paint a background over it.
  useEffect(() => {
    document.documentElement.classList.add('minibar-window');
    try {
      const saved = Number(localStorage.getItem(OPACITY_STORAGE));
      if (validOpacity(saved)) setOpacity(saved);
    } catch {
      // A blocked WebView store leaves the default appearance available.
    }
    return () => document.documentElement.classList.remove('minibar-window');
  }, []);

  const updateOpacity = (value: number) => {
    if (!validOpacity(value)) return;
    try {
      localStorage.setItem(OPACITY_STORAGE, String(value));
      setOpacity(value);
      setSettingsError(null);
    } catch {
      setSettingsError('home.compactBarOpacityFailed');
    }
  };

  const syncPin = async (next?: boolean) => {
    if (pinRequest.current || isStopping) return;
    pinRequest.current = true;
    setPinBusy(true);
    setSettingsError(null);
    try {
      setPinned(await invoke<boolean>('compact_bar_pin', next === undefined ? {} : { pinned: next }));
    } catch {
      setPinned(null);
      if (next === undefined) {
        setSettingsError('home.compactBarPinUnavailable');
      } else {
        // The native setter rolls back a failed save. Show the actual flag
        // even when the rollback or the window itself has failed.
        try {
          setPinned(await invoke<boolean>('compact_bar_pin'));
        } catch { /* Offer Retry when the state remains unknown. */ }
        setSettingsError('home.compactBarPinFailed');
      }
    } finally {
      pinRequest.current = false;
      setPinBusy(false);
    }
  };

  // Rust's RecordingState uses a monotonic Instant. Reading that duration keeps
  // this separate webview aligned through creation delays, pauses, and duplicate
  // minimize events instead of accumulating drift in a local +1 counter.
  useEffect(() => {
    let mounted = true;
    const syncFromNative = async () => {
      try {
        const { mic, system } = muteRevision.current;
        const state = await recordingService.getRecordingState();
        if (!mounted) return;
        const duration = state.active_duration ?? state.recording_duration;
        if (duration !== null) setElapsed(Math.max(0, Math.floor(duration)));
        setIsPaused(state.is_paused);
        if (mic === muteRevision.current.mic) setIsMicMuted(state.is_microphone_muted);
        if (system === muteRevision.current.system) setIsSystemMuted(state.is_system_audio_muted);
      } catch (error) {
        console.error('Compact bar: failed to sync recording state', error);
      }
    };
    void syncFromNative();
    const id = window.setInterval(syncFromNative, 500);
    return () => {
      mounted = false;
      window.clearInterval(id);
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    const unsubscribes: Array<() => void> = [];
    const track = (promise: Promise<() => void>, label: string) =>
      promise
        .then((stop) => (disposed ? stop() : unsubscribes.push(stop)))
        .catch((error) => console.error(`Compact bar: failed to listen for ${label}`, error));
    track(recordingService.onSystemAudioMuteChanged(({ muted }) => {
      if (disposed) return;
      muteRevision.current.system++;
      setIsSystemMuted(muted);
    }), 'system audio mute changes');
    track(recordingService.onMicrophoneMuteChanged(({ muted }) => {
      if (disposed) return;
      muteRevision.current.mic++;
      setIsMicMuted(muted);
    }), 'microphone mute changes');
    return () => {
      disposed = true;
      unsubscribes.forEach((stop) => stop());
    };
  }, []);

  const togglePause = useCallback(async () => {
    try {
      await invoke(isPaused ? 'resume_recording' : 'pause_recording');
    } catch (error) {
      console.error('Compact bar: pause/resume failed', error);
    }
  }, [isPaused]);

  const toggleMicMute = useCallback(async () => {
    if (isChangingMicMute || isChangingSystemMute || isStopping) return;
    setIsChangingMicMute(true);
    try {
      await recordingService.setMicrophoneMuted(!isMicMuted);
    } catch (error) {
      console.error('Compact bar: microphone mute failed', error);
    } finally {
      setIsChangingMicMute(false);
    }
  }, [isChangingMicMute, isChangingSystemMute, isMicMuted, isStopping]);

  const toggleSystemMute = useCallback(async () => {
    if (isChangingMicMute || isChangingSystemMute || isStopping) return;
    setIsChangingSystemMute(true);
    try {
      await recordingService.setSystemAudioMuted(!isSystemMuted);
    } catch (error) {
      console.error('Compact bar: system audio mute failed', error);
    } finally {
      setIsChangingSystemMute(false);
    }
  }, [isChangingMicMute, isChangingSystemMute, isStopping, isSystemMuted]);

  const expand = useCallback(() => {
    invoke('exit_compact_mode').catch((error) => console.error(error));
  }, []);

  const stop = useCallback(async () => {
    // Rust closes this native window as soon as it claims shutdown. Do not wait
    // for a frontend event from another webview to remove the bar.
    setIsStopping(true);
    try {
      await invoke<boolean>('stop_recording_from_minibar');
    } catch (error) {
      console.error('Compact bar: stop failed', error);
      setIsStopping(false);
    }
  }, []);

  const busy = isStopping || isChangingMicMute || isChangingSystemMute;

  return (
    <div
      onMouseDown={(event) => {
        if (event.button !== 0 || (event.target as Element).closest('button, input, label')) return;
        event.preventDefault();
        void getCurrentWindow().startDragging().catch((error) => {
          console.error('Compact bar: dragging failed', error);
        });
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !settingsOpen) return;
        event.preventDefault();
        setSettingsOpen(false);
        gear.current?.focus();
      }}
      className="af-minibar-frame flex select-none items-center gap-3 rounded-[22px] border px-4 text-af-text"
      data-paused={isPaused}
      style={{ '--af-minibar-opacity': opacity / 100 } as CSSProperties}
    >
      <button
        type="button"
        onClick={() => void stop()}
        disabled={busy}
        aria-label={t('home.stopRecording')}
        className="af-record-button relative flex h-12 w-12 shrink-0 items-center justify-center rounded-full shadow-sm transition-[background-color,transform] duration-150 motion-safe:enabled:active:scale-95 disabled:opacity-40"
      >
        {!isPaused && !isStopping && (
          <span className="pointer-events-none absolute inset-0 rounded-full ring-1 ring-af-record/60 ring-offset-2 ring-offset-af-elevated" />
        )}
        <Square size={15} fill="currentColor" />
      </button>

      <div className="af-minibar-clock w-[5.25rem] shrink-0 text-left leading-tight">
        <div className="text-base font-semibold tabular-nums tracking-tight">{formatClock(elapsed)}</div>
        <div className={cn('text-xs font-semibold', isStopping ? 'text-af-text-3' : 'af-minibar-status')}>
          {t(isStopping ? 'home.finishing' : isPaused ? 'home.paused' : 'home.recording')}
        </div>
      </div>

      <button
        type="button"
        onClick={() => void togglePause()}
        disabled={busy}
        aria-label={t(isPaused ? 'home.resumeRecording' : 'home.pauseRecording')}
        className={cn(sideButton, isPaused && 'af-minibar-warn text-af-warning ring-af-warning/60')}
      >
        {isPaused ? <Play size={15} fill="currentColor" /> : <Pause size={15} fill="currentColor" />}
      </button>

      <button type="button" onClick={expand} disabled={busy} aria-label={t('home.backToFullWindow')} className={sideButton}>
        <Maximize2 size={14} />
      </button>

      <button
        ref={gear}
        type="button"
        aria-label={t('home.compactBarSettings')}
        aria-expanded={settingsOpen}
        aria-controls="compact-bar-settings"
        disabled={isStopping}
        onClick={() => {
          setSettingsOpen(!settingsOpen);
          if (!settingsOpen) void syncPin();
        }}
        className={cn(sideButton, settingsOpen && 'text-af-accent ring-af-accent')}
      >
        <Settings size={16} />
      </button>

      <div className="h-8 w-px shrink-0 bg-af-border" />

      {/* Keep meters subscribed while settings temporarily replace their UI. */}
      <div className={settingsOpen ? 'hidden' : 'flex min-w-0 flex-1 items-center gap-3'}>
        <button
          type="button"
          onClick={() => void toggleMicMute()}
          disabled={busy}
          aria-pressed={isMicMuted}
          aria-label={t(isMicMuted ? 'home.unmuteMicrophone' : 'home.muteMicrophone')}
          className={laneButton(isMicMuted)}
        >
          {isMicMuted ? <MicOff size={15} strokeWidth={1.75} /> : <Mic size={15} strokeWidth={1.75} />}
          <LiveAudioVisualizer active={!isPaused && !isStopping && !isMicMuted} source="mic" bars={18} fill className="ml-2 min-w-0 flex-1" />
        </button>

        <button
          type="button"
          onClick={() => void toggleSystemMute()}
          disabled={busy}
          aria-pressed={isSystemMuted}
          aria-label={t(isSystemMuted ? 'home.unmuteOutput' : 'home.muteOutput')}
          aria-describedby={advice ? 'minibar-output-advice' : undefined}
          className={laneButton(isSystemMuted)}
        >
          {isSystemMuted ? <VolumeX size={15} strokeWidth={1.75} /> : <Volume2 size={15} strokeWidth={1.75} />}
          <LiveAudioVisualizer active={!isPaused && !isStopping && !isSystemMuted} source="system" onAdviceChange={setAdvice} bars={18} fill className="ml-2 min-w-0 flex-1" />
        </button>
        <span id="minibar-output-advice" role="status" className="sr-only">{advice}</span>
      </div>

      <div
        id="compact-bar-settings"
        hidden={!settingsOpen}
        role="group"
        aria-label={t('home.compactBarSettings')}
        className={cn(
          'min-w-0 flex-1 rounded-xl border border-af-border bg-af-elevated px-2.5 py-1.5',
          settingsOpen && 'grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3',
        )}
      >
        <button
          type="button"
          role={pinned === null ? undefined : 'switch'}
          aria-checked={pinned ?? undefined}
          aria-label={pinned === null ? undefined : t('home.compactBarPin')}
          aria-disabled={pinBusy || isStopping}
          aria-busy={pinBusy}
          onClick={() => void syncPin(pinned === null ? undefined : !pinned)}
          className="flex h-8 items-center gap-1.5 rounded-md border border-af-border-strong bg-af-panel px-2 text-xs font-medium hover:bg-af-hover aria-disabled:cursor-wait"
        >
          {t('home.compactBarPin')}
          <span className={cn('font-semibold', pinned ? 'text-af-accent' : 'text-af-text-3')} aria-hidden={pinned !== null}>
            {pinned !== null ? t(pinned ? 'common.on' : 'common.off') : pinBusy ? '…' : t('common.retry')}
          </span>
        </button>
        <div className="min-w-0">
          <div className="flex items-baseline justify-between gap-1 text-xs leading-none">
            <label htmlFor="compact-bar-opacity">{t('home.compactBarOpacity')}</label>
            <span aria-hidden="true" className="font-semibold tabular-nums">{t('home.compactBarOpacityValue', { percent: opacity })}</span>
          </div>
          <input
            id="compact-bar-opacity"
            type="range"
            min={MIN_OPACITY}
            max={MAX_OPACITY}
            step={OPACITY_STEP}
            value={opacity}
            aria-valuetext={t('home.compactBarOpacityValue', { percent: opacity })}
            disabled={isStopping}
            onChange={(event) => updateOpacity(event.currentTarget.valueAsNumber)}
            className="mt-0.5 block h-5 w-full cursor-pointer rounded-sm bg-transparent accent-af-accent focus-visible:outline-offset-0"
          />
        </div>
        {settingsError && <p role="status" className="col-span-full text-[11px] leading-none text-af-danger">{t(settingsError)}</p>}
      </div>
    </div>
  );
}
