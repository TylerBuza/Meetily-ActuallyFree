import { expect, test } from 'bun:test';
import type { CaptureSource, Transcript } from '@/types';
import { convertTranscriptsToSegments, mergeTurns } from '@/lib/transcript-turns';

function line(id: string, start: number, capture_source?: CaptureSource): Transcript {
  return {
    id, text: `  ${id}  `, timestamp: '12:00:00', speaker: 'Casey', speaker_edited: true,
    audio_start_time: start, audio_end_time: start + 1, capture_source,
  };
}

test('a shared display name never joins words across tracks or an unknown boundary', () => {
  const lines = [
    line('local', 0, 'mic'), line('remote', 1, 'system'), line('reply', 2, 'system'),
    line('legacy', 3), line('legacy-2', 4), line('next', 5, 'mic'), line('overlap', 5, 'mic'),
  ];
  const original = JSON.stringify(lines);
  const segments = convertTranscriptsToSegments(lines);
  const turns = mergeTurns(segments);
  expect(turns.map(t => [t.capture_source, t.memberIds])).toEqual([
    ['mic', ['local']], ['system', ['remote', 'reply']], [undefined, ['legacy', 'legacy-2']],
    ['mic', ['next']], ['mic', ['overlap']],
  ]);
  expect(turns[1]).toMatchObject({ timestamp: 1, endTime: 3, text: 'remote reply' });
  expect(segments[1]).toMatchObject({ text: '  remote  ', timestamp: 1, endTime: 2 });
  expect(JSON.stringify(lines)).toBe(original);
});

test('a missing or reversed interval cannot join a nearby line at playback time zero', () => {
  const lines = [
    { ...line('untimed', 0), audio_start_time: undefined, audio_end_time: undefined },
    { ...line('no-start', 0), audio_start_time: undefined },
    line('timed', 1),
    { ...line('no-end', 2), audio_end_time: undefined },
    { ...line('reversed', 3), audio_end_time: 2.5 },
    line('after', 4),
  ];
  const turns = mergeTurns(convertTranscriptsToSegments(lines));
  expect(turns.map(t => t.memberIds)).toEqual(lines.map(t => [t.id]));
});
