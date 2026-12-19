import { beforeEach, expect, test } from 'bun:test';
import { editedSpeaker, liveSpeakerFields, persistSpeakerRename, persistTurnSpeaker } from '../../src/lib/live-speaker-edits';

beforeEach(() => {
  const values = new Map<string, string>();
  globalThis.localStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: key => { values.delete(key); },
    clear: () => values.clear(), key: () => null, get length() { return values.size; },
  };
});

test('raw native history and future turns recover names only for their meeting', () => {
  persistSpeakerRename('one', 'Speaker 1', 'Alice');
  persistSpeakerRename('one', 'Alice', 'Bob');
  expect(editedSpeaker('one', 0, 'Speaker 1')).toBe('Bob');
  expect(editedSpeaker('one', 10, 'Speaker 1')).toBe('Bob');
  expect(editedSpeaker('two', 0, 'Speaker 1')).toBe('Speaker 1');
  expect(editedSpeaker('one', 1, 'You')).toBe('You');
});

test('sequence overrides survive changing UI IDs, merges and clearing a label', () => {
  persistTurnSpeaker('one', 0, 'Alice');
  persistSpeakerRename('one', 'Alice', 'Bob');
  expect(editedSpeaker('one', 0, 'Speaker 2')).toBe('Bob');
  expect(editedSpeaker('one', 1, 'Speaker 2')).toBe('Speaker 2');
  persistTurnSpeaker('one', 0, '');
  expect(editedSpeaker('one', 0, 'Speaker 2')).toBeUndefined();
});

test('restoring a previous name does not create alias cycles', () => {
  persistSpeakerRename('one', 'Speaker 1', 'Alice');
  persistSpeakerRename('one', 'Alice', 'Speaker 1');
  expect(editedSpeaker('one', 0, 'Speaker 1')).toBe('Speaker 1');
});

test('reusing a name preserves the most recent explicit assignment on replay', () => {
  persistSpeakerRename('one', 'Speaker 1', 'Dana');
  persistSpeakerRename('one', 'Dana', 'Sam');
  persistSpeakerRename('one', 'Speaker 2', 'Dana');
  expect(editedSpeaker('one', 0, 'Speaker 1')).toBe('Sam');
  expect(editedSpeaker('one', 1, 'Speaker 2')).toBe('Dana');
  expect(editedSpeaker('one', 2, 'Speaker 1 + Speaker 2')).toBe('Sam + Dana');
  persistSpeakerRename('one', 'Dana', 'Dee');
  expect(editedSpeaker('one', 3, 'Dana')).toBe('Sam');
  expect(editedSpeaker('one', 4, 'Speaker 1 + Speaker 2')).toBe('Sam + Dee');
});

test('an unreadable edit journal cannot swallow an incoming turn or be overwritten', () => {
  localStorage.setItem('meetily-speaker-edits:one', '{"turns":{},"aliases":{"Guest":23}}');
  expect(liveSpeakerFields('one', 0, 'Guest', 'system')).toMatchObject({
    speaker: 'Guest', capture_source: 'system', speaker_edited: false,
  });
  expect(() => persistSpeakerRename('one', 'Guest', 'Sam')).toThrow('Invalid saved speaker edits');
});

test('failed persistence is surfaced before UI edit acknowledgement', () => {
  localStorage.setItem = () => { throw new Error('quota'); };
  expect(() => persistSpeakerRename('one', 'Speaker 1', 'Alice')).toThrow('quota');
});

test('overlap names survive live history, reload and per-turn overrides', () => {
  persistSpeakerRename('one', 'Speaker 3', 'Host');
  expect(editedSpeaker('one', 0, 'You + Speaker 3 + Speaker 6')).toBe('You + Host + Speaker 6');
  persistTurnSpeaker('one', 1, 'You + Host + Speaker 6');
  persistSpeakerRename('one', 'Speaker 6', 'Guest name');
  expect(editedSpeaker('one', 1, 'Speaker 3')).toBe('You + Host + Guest name');
  expect(editedSpeaker('two', 0, 'Speaker 3 + Speaker 6')).toBe('Speaker 3 + Speaker 6');
});
