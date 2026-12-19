'use client';

/**
 * Plays a meeting's recording. Rust finds the file and allows it through the
 * asset protocol; the page gets a streaming URL plus transport controls. The
 * clock ticks on animation frames while playing so the transcript highlight
 * and scrubber move smoothly.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import { getMeetingAudio } from '@/lib/workspace-api';

export type AudioStatus = 'loading' | 'ready' | 'unavailable' | 'error';

export interface PlaybackClock {
  /** Recording seconds. No highlight before the first play or seek. */
  getSnapshot: () => number | null;
  subscribe: (notify: () => void) => () => void;
}

// Keep a stable sample between frames. Reading HTMLMediaElement.currentTime
// directly in getSnapshot would return a different value on each React read.
function createPlaybackClock() {
  let seconds: number | null = null;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => seconds,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    sample(element: HTMLAudioElement | null) {
      const next = element && (element.currentTime > 0 || !element.paused) ? element.currentTime : null;
      if (seconds === next) return;
      seconds = next;
      listeners.forEach(notify => notify());
    },
  };
}

export interface MeetingAudioControls {
  status: AudioStatus;
  /** The recording's file, once found. */
  path: string | null;
  playing: boolean;
  clock: PlaybackClock;
  duration: number;
  rate: number;
  play: () => void;
  pause: () => void;
  toggle: () => void;
  seek: (seconds: number, autoplay?: boolean) => void;
  skip: (delta: number) => void;
  setRate: (rate: number) => void;
}

export const PLAYBACK_RATES = [1, 1.25, 1.5, 1.75, 2];
/** Labs waveform scrubbing adds slower speeds for close listening. */
export const SLOW_PLAYBACK_RATES = [0.5, 0.75, ...PLAYBACK_RATES];

export function useMeetingAudio(meetingId: string | null | undefined): MeetingAudioControls {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [status, setStatus] = useState<AudioStatus>('loading');
  const [path, setPath] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [clock] = useState(createPlaybackClock);
  const [duration, setDuration] = useState(0);
  const [rate, setRateState] = useState(1);
  const rateRef = useRef(1);

  useEffect(() => {
    let cancelled = false;
    setStatus('loading');
    setPath(null);
    setPlaying(false);
    clock.sample(null);
    setDuration(0);
    if (!meetingId) {
      setStatus('unavailable');
      return;
    }
    void getMeetingAudio(meetingId)
      .then((audio) => {
        if (cancelled) return;
        if (!audio.path) {
          setStatus('unavailable');
          return;
        }
        setPath(audio.path);
        const element = new Audio();
        element.preload = 'metadata';
        element.playbackRate = rateRef.current;
        element.onloadedmetadata = () => {
          if (cancelled) return;
          setDuration(Number.isFinite(element.duration) ? element.duration : 0);
          setStatus('ready');
        };
        element.onerror = () => {
          setPlaying(false);
          setStatus('error');
        };
        element.onplay = () => {
          clock.sample(element);
          setPlaying(true);
        };
        element.onpause = element.onended = () => {
          clock.sample(element);
          setPlaying(false);
        };
        element.ontimeupdate = () => clock.sample(element);
        audioRef.current = element;
        element.src = convertFileSrc(audio.path);
      })
      .catch(() => !cancelled && setStatus('unavailable'));
    return () => {
      cancelled = true;
      const element = audioRef.current;
      if (element) {
        element.onloadedmetadata = element.onerror = element.onplay = null;
        element.onpause = element.onended = element.ontimeupdate = null;
        element.pause();
        element.removeAttribute('src');
        element.load();
      }
      audioRef.current = null;
    };
  }, [meetingId, clock]);

  // Only the playhead and the active turn subscribe. The meeting document,
  // editors and header do not need to render on every animation frame.
  useEffect(() => {
    if (!playing) return;
    const tick = () => {
      clock.sample(audioRef.current);
      frame = requestAnimationFrame(tick);
    };
    let frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, clock]);

  const play = useCallback(() => {
    const element = audioRef.current;
    void element?.play().catch(() => {
      if (element === audioRef.current) setStatus('error');
    });
  }, []);
  const pause = useCallback(() => audioRef.current?.pause(), []);
  const toggle = useCallback(() => {
    const element = audioRef.current;
    if (!element) return;
    if (element.paused) play();
    else element.pause();
  }, [play]);
  const seek = useCallback((seconds: number, autoplay = false) => {
    const element = audioRef.current;
    if (!element) return;
    const limit = Number.isFinite(element.duration) ? element.duration : seconds;
    element.currentTime = Math.max(0, Math.min(limit, seconds));
    clock.sample(element);
    if (autoplay && element.paused) play();
  }, [clock, play]);
  const skip = useCallback((delta: number) => {
    const element = audioRef.current;
    if (!element) return;
    element.currentTime = Math.max(0, Math.min(element.duration || Infinity, element.currentTime + delta));
    clock.sample(element);
  }, [clock]);
  const setRate = useCallback((next: number) => {
    rateRef.current = next;
    if (audioRef.current) audioRef.current.playbackRate = next;
    setRateState(next);
  }, []);

  return { status, path, playing, clock, duration, rate, play, pause, toggle, seek, skip, setRate };
}
