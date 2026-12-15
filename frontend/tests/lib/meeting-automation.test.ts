// Run with: pnpm dlx bun@1.3.10 test tests/lib/meeting-automation.test.ts
import { beforeEach, describe, setSystemTime, test } from 'bun:test';
import assert from 'node:assert/strict';

// The active call survives route changes in sessionStorage.
const store = new Map<string, string>();
const announced: string[] = [];
Object.assign(globalThis, {
  sessionStorage: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, String(value)),
    removeItem: (key: string) => void store.delete(key),
  },
  window: { location: new URL('http://fixture.test/'), dispatchEvent: (event: Event) => announced.push(event.type) },
});

const {
  automatedRecording,
  beginAutomatedRecording,
  endAutomatedRecording,
} = await import('../../src/lib/meeting-automation.ts');
const { launchRecording, prepareRecordingLaunch, takeRecordingLaunch } = await import('../../src/lib/recording-launch.ts');

const zoom = { app: 'Zoom', process: 'Zoom.exe' };

describe('meeting automation hand-off', () => {
  beforeEach(() => {
    store.clear();
    announced.length = 0;
  });

  test('a launch is taken once together with its owner', () => {
    launchRecording(() => {}, { call: zoom, signal: new AbortController().signal });
    const request = takeRecordingLaunch();
    assert.deepEqual(request && 'call' in request && request.call, zoom);
    assert.equal(takeRecordingLaunch(), null);
  });

  test('a stale start request is ignored', () => {
    const start = prepareRecordingLaunch(() => {}, { call: zoom, signal: new AbortController().signal });
    try {
      setSystemTime(Date.now() + 120_000);
      start();
    } finally {
      setSystemTime();
    }
    assert.equal(takeRecordingLaunch(), null);
    assert.deepEqual(announced, []);
  });

  test('only the recording automation started is stopped for its call', () => {
    assert.equal(automatedRecording(), null);
    beginAutomatedRecording(zoom);
    assert.deepEqual(automatedRecording(), zoom);
    endAutomatedRecording();
    assert.equal(automatedRecording(), null);
    assert.deepEqual(announced, ['meetily-automation-changed', 'meetily-automation-changed']);
  });

  test('reads the bare process name that #38 stored', () => {
    store.set('labsAutoRecordingProcess', 'Teams.exe');
    assert.deepEqual(automatedRecording(), { app: 'Teams.exe', process: 'Teams.exe' });
  });

  test('ending with nothing running announces nothing', () => {
    endAutomatedRecording();
    assert.deepEqual(announced, []);
  });
});
