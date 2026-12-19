import React, { useSyncExternalStore } from 'react';
import { act, create } from 'react-test-renderer';
import { expect, mock, test } from 'bun:test';
import type { MeetingAudioControls, PlaybackClock } from '@/hooks/useMeetingAudio';

mock.module('@tauri-apps/api/core', () => ({ convertFileSrc: (path: string) => path }));
mock.module('@/lib/workspace-api', () => ({ getMeetingAudio: async (id: string) => ({ path: id }) }));
const { useMeetingAudio } = await import('@/hooks/useMeetingAudio');

test('playback ticks update the playhead without rendering the meeting page or reviving stale audio', async () => {
  let audio!: MeetingAudioControls;
  let element!: AudioFixture;
  let pageRenders = 0;
  let sequence = 0;
  const frames = new Map<number, () => void>();
  class AudioFixture {
    duration = 62;
    currentTime = 0;
    paused = true;
    onplay?: () => void;
    onpause?: () => void;
    onloadedmetadata?: () => void;
    ontimeupdate?: () => void;
    constructor() { element = this; }
    async play() { this.paused = false; this.onplay?.(); }
    pause() { this.paused = true; this.onpause?.(); }
    removeAttribute() {}
    load() {}
  }
  Object.assign(globalThis, {
    Audio: AudioFixture,
    requestAnimationFrame: (tick: () => void) => {
      frames.set(++sequence, tick);
      return sequence;
    },
    cancelAnimationFrame: (id: number) => frames.delete(id),
  });
  function Playhead({ clock }: { clock: PlaybackClock }) {
    const seconds = useSyncExternalStore(clock.subscribe, clock.getSnapshot);
    return <span>{seconds ?? 'idle'}</span>;
  }
  function Page({ id }: { id: string }) {
    pageRenders++;
    audio = useMeetingAudio(id);
    return <Playhead clock={audio.clock} />;
  }
  let view!: ReturnType<typeof create>;
  await act(async () => { view = create(<Page id="first" />); });
  const shown = () => view.root.findByType('span').children[0];
  act(() => { element.onloadedmetadata?.(); });
  expect(shown()).toBe('idle');
  act(() => audio.play());
  expect(audio.playing).toBe(true);
  expect(shown()).toBe('0');
  const atStart = pageRenders;
  for (let frame = 1; frame <= 60; frame++) {
    element.currentTime = frame / 60;
    act(() => {
      for (const [id, tick] of [...frames]) {
        frames.delete(id);
        tick();
      }
    });
  }
  expect(shown()).toBe('1');
  expect(pageRenders).toBe(atStart);
  expect(frames.size).toBe(1);
  act(() => audio.pause());
  expect(frames.size).toBe(0);
  act(() => audio.seek(30));
  expect(shown()).toBe('30');
  act(() => audio.skip(90));
  expect(shown()).toBe('62');
  act(() => audio.seek(9, true));
  const first = element;
  await act(async () => { view.update(<Page id="second" />); });
  expect(first.paused).toBe(true);
  expect(first.ontimeupdate).toBeNull();
  expect(shown()).toBe('idle');
  expect(frames.size).toBe(0);
  act(() => audio.play());
  act(() => view.unmount());
  expect(element.paused).toBe(true);
  expect(frames.size).toBe(0);
});
