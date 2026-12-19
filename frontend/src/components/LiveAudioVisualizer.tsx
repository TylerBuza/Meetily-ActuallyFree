'use client';

/**
 * Live per-source audio level meter (mic OR system) rendered as animated bars.
 *
 * Levels are pushed from Rust via the `recording-audio-levels` event (pre-mix,
 * per source) — the webview cannot read system audio, so these meters are
 * intentionally Rust-driven rather than computed in JS.
 *
 * `fill` makes the bar row flex to fill its container. Narrow mute buttons
 * display the most recent samples that fit without changing the history.
 */

import { useEffect, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { SystemAudioLevelMonitor } from '@/lib/system-audio-level';
import { useI18n } from '@/i18n';

/**
 * Per-source live audio level sample emitted by the Rust audio pipeline
 * (see `AudioLevels` in `src-tauri/src/audio/pipeline.rs`). One event is sent
 * per incoming chunk, throttled to ~25/sec per source.
 */
interface RecordingAudioLevels {
  source: 'mic' | 'system' | string;
  rms: number;
  peak: number;
  limiter_hit?: boolean;
}

interface LiveAudioVisualizerProps {
  /** Whether recording is active and un-paused. When false the meter idles flat. */
  active: boolean;
  /** Which audio source to visualize: your microphone or the system/other participants. */
  source?: 'mic' | 'system';
  /** Number of history bars to render (acts like a small scrolling VU meter). */
  bars?: number;
  /** Stretch the bars to fill the container width instead of a fixed 3px each. */
  fill?: boolean;
  className?: string;
  /**
   * Preview samples (device picker) instead of the recording-audio-levels event.
   * `tick` advances once per sample so the history scrolls the same way as live.
   */
  feedRms?: number;
  feedPeak?: number;
  feedTick?: number;
  /** Multiplies the drawn level. Preview meters use this so the slider changes the graph immediately. */
  displayGain?: number;
  /** A mute button owns focus, the tooltip and live region for an embedded meter. */
  onAdviceChange?: (advice: string | null) => void;
}

const SILENCE_DB = -50;
const FULL_DB = -16;

/** Linear amplitude from an RMS/peak pair. Speech on a raw device is often well below 0.05. */
function amplitudeOf(rms: number, peak: number): number {
  return Math.max(0, peak, rms * 1.45);
}

/**
 * Map amplitude to a 0..1 meter using a speech-range decibel scale.
 * -50 dB sits on the floor and -16 dB is full.
 * `gain` is the volume slider, applied before the decibel
 * conversion so the bars show output level, not the raw input.
 */
function visualLevel(amplitude: number, gain = 1): number {
  const output = amplitude * Math.max(0.05, gain);
  const db = 20 * Math.log10(Math.max(output, 1e-6));
  const span = (db - SILENCE_DB) / (FULL_DB - SILENCE_DB);
  return Math.min(1, Math.max(0, span));
}

/**
 * A compact, event-driven audio level meter. It subscribes to the Rust
 * `recording-audio-levels` event and renders a small row of bars that scrolls
 * as new samples arrive. Unlike a `getUserMedia`-based visualizer, this does
 * NOT open a second microphone stream (which would compete with the recording
 * capture) and it can faithfully show *system* audio, which the webview cannot
 * capture on its own.
 */
export function LiveAudioVisualizer({
  active,
  source = 'mic',
  bars = 6,
  fill = false,
  className = '',
  feedRms,
  feedPeak,
  feedTick,
  displayGain = 1,
  onAdviceChange,
}: LiveAudioVisualizerProps) {
  const { t } = useI18n();
  const previewMode = feedTick !== undefined;
  const [levels, setLevels] = useState<number[]>(() => new Array(bars).fill(0));
  const [limiterWarning, setLimiterWarning] = useState(false);
  const [lowWarning, setLowWarning] = useState(false);
  const [lowMonitor] = useState(() => new SystemAudioLevelMonitor());
  const lowClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const levelsRef = useRef(levels);
  const limiterStartedAtRef = useRef<number | null>(null);
  const limiterLastHitAtRef = useRef<number | null>(null);
  const limiterClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Reset the history buffer when the bar count changes.
  useEffect(() => {
    const fresh = new Array(bars).fill(0);
    levelsRef.current = fresh;
    setLevels(fresh);
  }, [bars]);

  useEffect(() => {
    if (!previewMode) return;
    const level = amplitudeOf(feedRms ?? 0, feedPeak ?? 0);
    const next = levelsRef.current.slice(1);
    next.push(level);
    levelsRef.current = next;
    setLevels(next);
  }, [previewMode, feedTick, feedRms, feedPeak]);

  useEffect(() => {
    if (previewMode) return;
    if (!active) {
      lowMonitor.reset();
      setLowWarning(false);
      const idle = new Array(bars).fill(0);
      levelsRef.current = idle;
      setLevels(idle);
      limiterStartedAtRef.current = null;
      limiterLastHitAtRef.current = null;
      setLimiterWarning(false);
      if (limiterClearTimerRef.current) {
        clearTimeout(limiterClearTimerRef.current);
        limiterClearTimerRef.current = null;
      }
      return;
    }

    let mounted = true;
    let unlisten: (() => void) | undefined;

    (async () => {
      try {
        const stopListening = await listen<RecordingAudioLevels>('recording-audio-levels', (event) => {
          if (!mounted) return;
          const payload = event.payload;
          if (payload.source !== source) return;

          const level = amplitudeOf(payload.rms, payload.peak);
          const next = levelsRef.current.slice(1);
          next.push(level);
          levelsRef.current = next;
          setLevels(next);

          if (source === 'system') {
            // Native recording levels already include system gain. displayGain
            // belongs to the device preview and must not amplify this check twice.
            setLowWarning(lowMonitor.update(payload.rms, payload.peak, performance.now()));
            if (lowClearTimerRef.current) clearTimeout(lowClearTimerRef.current);
            // Some backends stop sending events during silence or device loss.
            lowClearTimerRef.current = setTimeout(() => {
              lowMonitor.reset();
              setLowWarning(false);
            }, 1000);
          }

          if (source === 'system' && payload.limiter_hit) {
            const now = performance.now();
            const lastHit = limiterLastHitAtRef.current;
            if (lastHit === null || now - lastHit > 250) {
              limiterStartedAtRef.current = now;
            }
            limiterLastHitAtRef.current = now;

            const startedAt = limiterStartedAtRef.current;
            if (startedAt !== null && now - startedAt >= 750) {
              setLimiterWarning(true);
            }

            if (limiterClearTimerRef.current) {
              clearTimeout(limiterClearTimerRef.current);
            }
            limiterClearTimerRef.current = setTimeout(() => {
              limiterStartedAtRef.current = null;
              limiterLastHitAtRef.current = null;
              setLimiterWarning(false);
            }, 1500);
          }
        });
        if (mounted) {
          unlisten = stopListening;
        } else {
          stopListening();
        }
      } catch {
        // Not in a Tauri context (e.g. plain browser dev) — silently idle.
      }
    })();

    return () => {
      mounted = false;
      if (unlisten) unlisten();
      if (lowClearTimerRef.current) {
        clearTimeout(lowClearTimerRef.current);
        lowClearTimerRef.current = null;
      }
      lowMonitor.reset();
      setLowWarning(false);
      if (limiterClearTimerRef.current) {
        clearTimeout(limiterClearTimerRef.current);
        limiterClearTimerRef.current = null;
      }
      limiterStartedAtRef.current = null;
      limiterLastHitAtRef.current = null;
      setLimiterWarning(false);
    };
  }, [active, source, bars, previewMode, lowMonitor]);

  // Your voice in the accent color, everyone else in violet, amber when clipping.
  const barColor = !active
    ? 'var(--af-text-4)'
    : limiterWarning || lowWarning
      ? 'var(--af-warning)'
      : source === 'mic'
        ? 'var(--af-accent)'
        : 'var(--af-c-violet)';
  const warning = source === 'system' && !previewMode && active && (limiterWarning || lowWarning);
  const advice = warning ? t(limiterWarning ? 'home.systemAudioHittingLimiter' : 'feedback.lowSystemAudioAdvice') : null;
  const sourceLabel = t(source === 'mic' ? 'home.microphone' : 'home.systemAudio');
  const levelKey = !warning ? 'home.audioLevel' : limiterWarning ? 'home.audioLevelTooLoud' : 'home.audioLevelVeryQuiet';

  // Keep the parent out of sample updates. Only the onset, change or end of
  // advice needs to update a mute button's description.
  useEffect(() => { onAdviceChange?.(advice); }, [onAdviceChange, advice]);
  useEffect(() => () => onAdviceChange?.(null), [onAdviceChange]);

  return (
    <span
      className={`flex h-4 items-center ${fill ? 'w-full' : ''} ${className}`}
      role="group"
      aria-label={t(levelKey, { source: sourceLabel })}
      title={!onAdviceChange && advice ? advice : undefined}
    >
      <span aria-hidden className={`flex h-full items-end ${fill ? 'af-meter-history min-w-0 flex-1 gap-px' : 'gap-[2px]'}`}>
        {levels.map((level, index) => {
          const shown = visualLevel(level, displayGain);
          return (
            <span
              key={index}
              className={`${fill ? 'min-w-0 flex-1' : 'w-[3px]'} h-full origin-bottom rounded-sm transition-[transform,opacity] duration-75 ease-out`}
              style={{
                backgroundColor: barColor,
                transform: `scaleY(${Math.max(0.09, shown)})`,
                opacity: active ? 0.45 + shown * 0.55 : 0.45,
              }}
            />
          );
        })}
      </span>
      {advice && (
        <span
          {...(onAdviceChange ? { 'aria-hidden': true } : { role: 'status', tabIndex: 0, 'aria-label': advice, title: advice })}
          className="af-meter-alert ml-1.5 shrink-0 whitespace-nowrap text-[11px] font-semibold leading-3 text-af-warning"
        >
          {limiterWarning ? 'Too loud' : 'Low audio'}
        </span>
      )}
    </span>
  );
}
