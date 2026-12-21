'use client';

import { useSyncExternalStore } from 'react';
import type { MessageKey } from '@/i18n';

/**
 * App themes. Colors live in globals.css as channel tokens under
 * `:root[data-theme='…']`; this module only decides which theme is active.
 *
 * The choice is stored in localStorage, which the main window and the minibar
 * share, so a change in Settings repaints both.
 */
export type AppTheme = 'midnight' | 'vanilla' | 'charcoal' | 'deep-night';
export type ThemePreference = AppTheme | 'system';

export interface ThemeInfo {
  id: AppTheme;
  label: MessageKey;
  description: MessageKey;
  dark: boolean;
}

const THEMES: ThemeInfo[] = [
  {
    id: 'midnight',
    label: 'settings.themeMidnight',
    description: 'settings.themeMidnightDescription',
    dark: true,
  },
  {
    id: 'vanilla',
    label: 'settings.themeVanilla',
    description: 'settings.themeVanillaDescription',
    dark: false,
  },
  {
    id: 'charcoal',
    label: 'settings.themeCharcoal',
    description: 'settings.themeCharcoalDescription',
    dark: true,
  },
  {
    id: 'deep-night',
    label: 'settings.themeDeepNight',
    description: 'settings.themeDeepNightDescription',
    dark: true,
  },
];

export const THEME_OPTIONS = [
  ...THEMES,
  { id: 'system', label: 'settings.themeSystem', description: 'settings.themeSystemDescription' } as const,
];

export const DEFAULT_THEME: AppTheme = 'midnight';
const THEME_STORAGE_KEY = 'meetily_theme';
const SYSTEM_LIGHT = '(prefers-color-scheme: light)';
const listeners = new Set<() => void>();
let paintFrame: number | undefined;
let systemLight: MediaQueryList | undefined;

function normalizeTheme(value: string | null): ThemePreference {
  if (value === 'system') return value;
  // Stored by the old light/dark toggle.
  if (value === 'light') return 'vanilla';
  return THEMES.find(({ id }) => id === value)?.id ?? DEFAULT_THEME;
}

export function themeInfo(theme: AppTheme): ThemeInfo {
  return THEMES.find((entry) => entry.id === theme) ?? THEMES[0];
}

export function getSavedAppTheme(): ThemePreference {
  if (typeof window === 'undefined') return DEFAULT_THEME;
  try {
    return normalizeTheme(localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return DEFAULT_THEME;
  }
}

const currentTheme = (): AppTheme => {
  const theme = document.documentElement.getAttribute('data-theme');
  return THEMES.find(({ id }) => id === theme)?.id ?? DEFAULT_THEME;
};
const currentPreference = () => normalizeTheme(document.documentElement.getAttribute('data-theme-preference') ?? currentTheme());

function systemPalette(): AppTheme {
  const light = systemLight ?? window.matchMedia?.(SYSTEM_LIGHT);
  return light?.matches ? 'vanilla' : 'midnight';
}

// Keep the selected option separate from the painted palette. Command search
// and Settings show System; the editor and notifications need its current colors.
function paintTheme(preference: ThemePreference) {
  const info = themeInfo(preference === 'system' ? systemPalette() : preference);
  const root = document.documentElement;
  const changed = currentTheme() !== info.id;
  const preferenceChanged = currentPreference() !== preference;
  if (changed && typeof window.requestAnimationFrame === 'function') {
    // Let the browser paint one complete palette before restoring hover
    // transitions. A second switch during that frame owns the cleanup.
    root.setAttribute('data-theme-changing', '');
    if (paintFrame != null) window.cancelAnimationFrame(paintFrame);
    paintFrame = window.requestAnimationFrame(() => {
      paintFrame = window.requestAnimationFrame(() => {
        root.removeAttribute('data-theme-changing');
        paintFrame = undefined;
      });
    });
  }
  root.setAttribute('data-theme-preference', preference);
  root.setAttribute('data-theme', info.id);
  root.classList.toggle('dark', info.dark);
  if (changed || preferenceChanged) listeners.forEach((notify) => notify());
  return info;
}

/** A system appearance change only repaints. Only explicit choices are saved. */
export function applyAppTheme(preference: ThemePreference, persist = false) {
  if (typeof window === 'undefined') return;
  const info = paintTheme(preference);
  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, preference);
    } catch {
      // Storage can be unavailable in locked-down webviews; the paint still applies.
    }
  }
  if ('__TAURI_INTERNALS__' in window) {
    void import('@tauri-apps/api/window')
      .then(({ getCurrentWindow }) => {
        if (currentPreference() !== preference) return;
        return getCurrentWindow().setTheme(preference === 'system' ? null : info.dark ? 'dark' : 'light');
      })
      .catch((error) => console.warn('Failed to sync the native window theme:', error));
  }
}

/**
 * Runs in <head> before the first paint so the window never flashes the
 * default theme. Kept dependency-free because it is inlined as a string.
 */
export const THEME_BOOT_SCRIPT = `
(function () {
  try {
    var saved = localStorage.getItem('${THEME_STORAGE_KEY}');
    var preference = ${JSON.stringify(THEME_OPTIONS.map(({ id }) => id))}.includes(saved)
      ? saved
      : (saved === 'light' ? 'vanilla' : '${DEFAULT_THEME}');
    var theme = preference === 'system'
      ? (window.matchMedia && window.matchMedia('${SYSTEM_LIGHT}').matches ? 'vanilla' : 'midnight')
      : preference;
    var root = document.documentElement;
    root.setAttribute('data-theme-preference', preference);
    root.setAttribute('data-theme', theme);
    if (theme === 'vanilla') root.classList.remove('dark');
    else root.classList.add('dark');
  } catch (_) {}
})();
`;

function onStorage(event: StorageEvent) {
  if (event.key === THEME_STORAGE_KEY || event.key === null) applyAppTheme(normalizeTheme(event.newValue));
}

function onAppearanceChange() {
  if (currentPreference() === 'system') paintTheme('system');
}

// One storage handler per window, even with several mounted editors. Read the
// painted value so controls also stay current when storage writes are blocked.
function subscribe(notify: () => void) {
  if (listeners.size === 0) {
    window.addEventListener('storage', onStorage);
    systemLight = window.matchMedia?.(SYSTEM_LIGHT);
    systemLight?.addEventListener('change', onAppearanceChange);
  }
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
    if (listeners.size === 0) {
      window.removeEventListener('storage', onStorage);
      systemLight?.removeEventListener('change', onAppearanceChange);
      systemLight = undefined;
    }
  };
}

const saveTheme = (theme: ThemePreference) => applyAppTheme(theme, true);

export function useAppTheme(): [AppTheme, typeof saveTheme] {
  return [useSyncExternalStore(subscribe, currentTheme, () => DEFAULT_THEME), saveTheme];
}

export function useThemePreference(): [ThemePreference, typeof saveTheme] {
  return [useSyncExternalStore(subscribe, currentPreference, () => DEFAULT_THEME), saveTheme];
}
