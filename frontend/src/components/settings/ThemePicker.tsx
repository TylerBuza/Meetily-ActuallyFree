'use client';

import { Check } from 'lucide-react';
import { THEME_OPTIONS, useThemePreference, type AppTheme } from '@/lib/app-theme';
import { useI18n } from '@/i18n';

const themeText = {
  midnight: ['settings.themeMidnight', 'settings.themeMidnightDescription'],
  vanilla: ['settings.themeVanilla', 'settings.themeVanillaDescription'],
  charcoal: ['settings.themeCharcoal', 'settings.themeCharcoalDescription'],
  system: ['settings.themeSystem', 'settings.themeSystemDescription'],
} as const;

/** A tiny rendition of the app in the theme's own colors. */
function ThemePreview({ theme }: { theme: AppTheme }) {
  return (
    <span aria-hidden data-af-preview={theme} className="af-theme-preview flex h-full w-full overflow-hidden rounded-md border border-af-text/10 bg-af-panel">
      <span className="flex w-[29%] flex-col gap-2 border-r border-af-border bg-af-bg px-[5%] py-3">
        <span className="h-2 rounded-sm bg-af-record-fill" />
        {[0, 1, 2].map((row) => (
          <span key={row} className="h-1 rounded-full bg-af-text/25" />
        ))}
      </span>
      <span className="flex flex-1 flex-col gap-1.5 px-[7%] py-3">
        <span className="h-1.5 w-2/3 rounded-full bg-af-text/80" />
        <span className="h-1 w-1/2 rounded-full bg-af-text/30" />
        <span className="mt-1 h-3 w-4/5 self-end rounded-sm bg-af-accent/25" />
        <span className="h-3 w-3/5 rounded-sm bg-af-accent" />
      </span>
    </span>
  );
}

export function ThemePicker() {
  const { t } = useI18n();
  const [current, setTheme] = useThemePreference();

  return (
    <div
      role="radiogroup"
      aria-label={t('settings.themeTitle')}
      className="af-theme-options grid grid-cols-4 gap-3"
    >
      {THEME_OPTIONS.map((theme) => (
        <label
          key={theme.id}
          data-state={current === theme.id ? 'checked' : 'unchecked'}
          className="group relative flex min-w-0 flex-col gap-2 rounded-xl border border-af-border-strong bg-af-panel p-2 text-left hover:border-af-text-4 data-[state=checked]:border-af-accent data-[state=checked]:bg-af-accent/10 data-[state=checked]:ring-1 data-[state=checked]:ring-af-accent"
        >
          {/* Native radios move focus and select in the same key event, even
              when keyup arrives before another frame can paint. */}
          <input
            type="radio"
            name="app-theme"
            value={theme.id}
            checked={current === theme.id}
            onChange={() => setTheme(theme.id)}
            className="absolute inset-0 z-10 h-full w-full cursor-pointer appearance-none rounded-xl focus-visible:outline-offset-4"
          />
          <span className="af-theme-swatch relative h-[82px] w-full">
            {theme.id === 'system' ? (
              <>
                <ThemePreview theme="vanilla" />
                <span className="absolute inset-0 [clip-path:inset(0_0_0_50%)]"><ThemePreview theme="midnight" /></span>
              </>
            ) : <ThemePreview theme={theme.id} />}
          </span>
          <span className="flex w-full min-w-0 flex-1 items-start gap-1 px-1 pb-0.5">
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-semibold text-af-text">{t(themeText[theme.id][0])}</span>
              <span className="mt-0.5 block text-xs text-af-text-3">{t(themeText[theme.id][1])}</span>
            </span>
            <span
              aria-hidden
              className="mt-0.5 grid h-[18px] w-[18px] shrink-0 place-items-center rounded-full border border-af-text-4 group-data-[state=checked]:border-af-accent group-data-[state=checked]:bg-af-accent"
            >
              {current === theme.id && <Check className="h-3 w-3 text-af-on-accent" strokeWidth={3} />}
            </span>
          </span>
        </label>
      ))}
    </div>
  );
}
