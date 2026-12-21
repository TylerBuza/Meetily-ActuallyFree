import React from 'react';
import { runInNewContext } from 'node:vm';
import { act, create } from 'react-test-renderer';
import { expect, test } from 'bun:test';
import { applyAppTheme, getSavedAppTheme, themeInfo, THEME_BOOT_SCRIPT, useAppTheme, useThemePreference, type AppTheme } from '@/lib/app-theme';
import { scrollBehavior } from '@/lib/motion';

function webview(saved: string | null, blocked = false, light = false) {
  // The exported HTML starts in Midnight before its inline boot script runs.
  const attributes = new Map([['data-theme', 'midnight']]);
  const classes = new Set(['dark']);
  const root = {
    classList: {
      add: (name: string) => classes.add(name),
      remove: (name: string) => classes.delete(name),
      toggle: (name: string, on: boolean) => on ? classes.add(name) : classes.delete(name),
    },
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    getAttribute: (name: string) => attributes.get(name) ?? null,
    removeAttribute: (name: string) => attributes.delete(name),
  };
  const localStorage = {
    getItem(key: string) {
      if (blocked) throw new Error('Storage is unavailable');
      return key === 'meetily_theme' ? saved : null;
    },
    setItem(key: string, value: string) {
      if (blocked) throw new Error('Storage is unavailable');
      expect(key).toBe('meetily_theme');
      saved = value;
    },
  };
  let id = 0;
  const frames = new Map<number, () => void>();
  const appearance = Object.assign(new EventTarget(), { matches: light });
  const window = Object.assign(new EventTarget(), {
    matchMedia: (query: string) => query === '(prefers-color-scheme: light)' ? appearance : undefined,
    requestAnimationFrame(task: () => void) {
      frames.set(++id, task);
      return id;
    },
    cancelAnimationFrame: (token: number) => frames.delete(token),
  });
  const document = { documentElement: root };
  Object.assign(globalThis, { document, localStorage, window });
  runInNewContext(THEME_BOOT_SCRIPT, { document, localStorage, window });
  return {
    current: () => [attributes.get('data-theme'), classes.has('dark')],
    stored: () => saved,
    changing: () => attributes.has('data-theme-changing'),
    frame() {
      for (const [token, task] of [...frames]) {
        frames.delete(token);
        task();
      }
    },
    storage(key: string | null, newValue: string | null) {
      window.dispatchEvent(Object.assign(new Event('storage'), { key, newValue }));
    },
    systemLight(next: boolean) {
      appearance.matches = next;
      appearance.dispatchEvent(new Event('change'));
    },
  };
}

test('the pre-paint script and runtime agree on stored, legacy, absent and invalid preferences', () => {
  for (const [saved, expected] of [
    ['midnight', 'midnight'], ['charcoal', 'charcoal'], ['vanilla', 'vanilla'], ['deep-night', 'deep-night'],
    ['light', 'vanilla'], ['dark', 'midnight'], [null, 'midnight'], ['unknown', 'midnight'],
  ] as const) {
    const page = webview(saved);
    expect(page.current()).toEqual([expected, expected !== 'vanilla']);
    expect(getSavedAppTheme()).toBe(expected);
    expect(page.stored()).toBe(saved);
  }
});

test('only the latest switch restores transitions, even when switching between paint frames', () => {
  const page = webview('midnight');
  applyAppTheme('vanilla', true);
  expect(page.current()).toEqual(['vanilla', false]);
  page.frame();
  applyAppTheme('midnight', true);
  applyAppTheme('deep-night', true);
  page.frame();
  expect(page.changing()).toBe(true);
  page.frame();
  expect(page.changing()).toBe(false);
  expect(page.current()).toEqual(['deep-night', true]);
  expect(page.stored()).toBe('deep-night');
  expect(themeInfo('deep-night').dark).toBe(true);
  applyAppTheme('deep-night');
  expect(page.changing()).toBe(false);
});

function ThemeConsumer() {
  const [theme, save] = useAppTheme();
  return <button onClick={() => save('vanilla')}>{theme}</button>;
}

test('System follows appearance from first paint, while a pinned palette ignores OS changes', () => {
  const page = webview('system', false, true);
  expect(page.current()).toEqual(['vanilla', false]);
  expect(getSavedAppTheme()).toBe('system');
  function Picker() {
    const [selected] = useThemePreference();
    return <span>{selected}</span>;
  }
  let view!: ReturnType<typeof create>;
  act(() => { view = create(<><Picker /><ThemeConsumer /></>); });
  const selected = () => view.root.findByType('span').children[0];
  const painted = () => view.root.findByType('button').children[0];
  expect(selected()).toBe('system');
  act(() => { page.systemLight(false); });
  expect(painted()).toBe('midnight');
  expect(page.current()).toEqual(['midnight', true]);
  expect(page.stored()).toBe('system');
  // The effective palette is unchanged, but the selected option must update.
  act(() => { page.storage('meetily_theme', 'midnight'); });
  expect(selected()).toBe('midnight');
  act(() => { page.storage('meetily_theme', 'deep-night'); });
  expect(selected()).toBe('deep-night');
  act(() => { page.systemLight(true); });
  expect(painted()).toBe('deep-night');
  act(() => { applyAppTheme('system', true); });
  expect(painted()).toBe('vanilla');
  expect(page.stored()).toBe('system');
  act(() => { view.unmount(); });
  page.systemLight(false);
  expect(page.current()).toEqual(['vanilla', false]);
  page.frame();
  page.frame();
});

test('window storage changes reach all mounted controls without writing back; cleanup removes the listener', () => {
  const page = webview('charcoal');
  const pair = <><ThemeConsumer /><ThemeConsumer /></>;
  let view!: ReturnType<typeof create>;
  act(() => { view = create(pair); });
  const check = (theme: AppTheme) => {
    expect(view.root.findAllByType('button').map(button => button.children[0])).toEqual([theme, theme]);
  };
  check('charcoal');
  act(() => { page.storage('unrelated', 'vanilla'); });
  check('charcoal');
  act(() => { page.storage('meetily_theme', 'light'); });
  check('vanilla');
  expect(page.stored()).toBe('charcoal');
  act(() => { page.storage(null, null); });
  check('midnight');
  act(() => { view.root.findAllByType('button')[0].props.onClick(); });
  check('vanilla');
  expect(page.stored()).toBe('vanilla');
  act(() => { view.unmount(); });
  page.storage('meetily_theme', 'midnight');
  expect(page.current()).toEqual(['vanilla', false]);
  page.frame();
  page.frame();
});

test('a locked-down webview still paints and reports the chosen theme', () => {
  const page = webview(null, true);
  expect(getSavedAppTheme()).toBe('midnight');
  let view!: ReturnType<typeof create>;
  act(() => { view = create(<ThemeConsumer />); });
  act(() => { view.root.findByType('button').props.onClick(); });
  expect(view.root.findByType('button').children).toEqual(['vanilla']);
  expect(page.current()).toEqual(['vanilla', false]);
  expect(page.stored()).toBeNull();
  act(() => { view.unmount(); });
  page.frame();
  page.frame();
});

test('programmatic scrolling respects reduced motion changes during a session', () => {
  let reduce = false;
  Object.assign(globalThis, {
    window: { matchMedia: (query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)' && reduce }) },
  });
  expect(scrollBehavior()).toBe('smooth');
  reduce = true;
  expect(scrollBehavior()).toBe('instant');
});
