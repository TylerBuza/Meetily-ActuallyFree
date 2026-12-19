import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { expect, mock, test } from 'bun:test';

mock.module('@/contexts/OnboardingContext', () => ({ useOnboarding: () => ({}) }));
mock.module('@/hooks/usePlatform', () => ({ usePlatform: () => 'windows' }));
mock.module('next/image', () => ({ default: () => null }));
const { WelcomeStep } = await import('../../src/components/onboarding/steps/WelcomeStep');
const { AboutSettings } = await import('../../src/components/AboutSettings');
const { LocalStackStatus } = await import('../../src/components/LocalStackStatus');

function checkDisclosure(copy: string) {
  expect(copy).not.toMatch(/nothing leaves|never leaves|only if you add an api key/i);
  expect(copy).toMatch(/cloud providers/i);
  expect(copy).toMatch(/even with local models/i);
  expect(copy).toMatch(/assistants can send approved content/i);
}

// Static rendering never starts onboarding, reads app data or contacts a provider.
test('Welcome explains optional sharing with local inference', () => {
  checkDisclosure(renderToStaticMarkup(<WelcomeStep />));
});

test('About explains optional sharing with local inference', () => {
  checkDisclosure(renderToStaticMarkup(<AboutSettings />));
});

test('Local stack fallback and native status carry the same sharing disclosure', () => {
  const fallback = renderToStaticMarkup(<LocalStackStatus />);
  const source = readFileSync(new URL('../../src-tauri/src/whisper_engine/commands.rs', import.meta.url), 'utf8');
  const native = source.match(/"networkNote":\s*"([^"]+)"/)?.[1];
  expect(native).toBeDefined();
  checkDisclosure(native!);
  checkDisclosure(fallback);
  expect(fallback).toContain(native!);
});
