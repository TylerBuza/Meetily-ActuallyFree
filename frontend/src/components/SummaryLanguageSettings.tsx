'use client';

import { useCallback, useState } from 'react';
import { Globe, Pin } from 'lucide-react';
import { Popover, PopoverTrigger, PopoverContent } from '@/components/ui/popover';
import { LanguagePickerPopover } from '@/components/LanguagePickerPopover';
import { useRecentLanguages } from '@/hooks/useRecentLanguages';
import { labelForCode } from '@/lib/summary-languages';
import { isComposing } from '@/lib/keyboard';
import { useI18n } from '@/i18n';

export function SummaryLanguageSettings() {
  const { t } = useI18n();
  const { recents, pinned, addRecent, removeRecent, setPinned } = useRecentLanguages();
  const [pickerOpen, setPickerOpen] = useState(false);
  const closePicker = useCallback(() => setPickerOpen(false), []);

  const togglePin = (code: string) => {
    setPinned(pinned === code ? null : code);
  };

  return (
    <div className="rounded-2xl border border-af-border bg-af-panel-2/40 p-5 relative">
      <div className="flex items-center gap-2 mb-2">
        <Globe size={18} className="text-af-text-3" />
        <h3 className="text-[15px] font-semibold text-af-text">{t('summaries.summaryLanguage')}</h3>
      </div>
      <p className="text-sm text-af-text-2 mb-4">
        {t('summaries.summaryLanguageDescription')}
      </p>

      <div className="flex flex-wrap items-center gap-2">
        {recents.map((code) => {
          const isPinned = pinned === code;
          const language = labelForCode(code, t);
          return (
            <span
              key={code}
              className={`inline-flex items-center rounded-full border text-sm overflow-hidden ${
                isPinned
                  ? 'bg-af-accent/10 border-af-accent/40 text-af-accent'
                  : 'bg-af-panel-2 border-af-border text-af-text'
              }`}
            >
              <button
                type="button"
                aria-label={t(isPinned ? 'summaries.unpinAsDefault' : 'summaries.pinAsDefault', { language })}
                aria-pressed={isPinned}
                title={t(isPinned ? 'summaries.clickToUnsetDefault' : 'summaries.clickToSetDefault')}
                onClick={() => togglePin(code)}
                className={`flex items-center gap-1.5 pl-3 pr-2 py-1 hover:brightness-95 active:brightness-90 ${
                  isPinned ? 'text-af-accent' : 'text-af-text'
                }`}
              >
                <Pin
                  size={14}
                  className={isPinned ? 'text-af-accent' : 'text-af-text-4'}
                  fill={isPinned ? 'currentColor' : 'none'}
                />
                {language}
              </button>
              <button
                type="button"
                aria-label={t('summaries.removeLanguage', { language })}
                onClick={() => removeRecent(code)}
                className={`pr-2.5 pl-0.5 py-1 leading-none ${isPinned ? 'text-af-accent hover:text-af-accent' : 'text-af-text-4 hover:text-af-text-2'}`}
              >
                ×
              </button>
            </span>
          );
        })}

        <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              disabled={recents.length >= 5}
              className="inline-flex items-center gap-1 rounded-full border border-dashed border-af-border-strong px-3 py-1 text-sm text-af-text-2 hover:border-af-border-strong hover:text-af-text disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t('summaries.addLanguage')}
            </button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            className="w-auto p-0 border-0 shadow-none bg-transparent"
            onEscapeKeyDown={(event) => { if (isComposing(event)) event.preventDefault(); }}
          >
            <LanguagePickerPopover
              mode="settings"
              value={null}
              onChange={(code) => {
                if (code) addRecent(code);
                closePicker();
              }}
              onClose={closePicker}
            />
          </PopoverContent>
        </Popover>
      </div>

      <p className="text-xs text-af-text-4 mt-3">
        {pinned
          ? t('summaries.pinnedDefaultHint', { language: labelForCode(pinned, t) })
          : t('summaries.defaultLanguageHint')}
      </p>
    </div>
  );
}
