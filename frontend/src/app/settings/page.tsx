'use client';

/**
 * Settings, laid out like the rest of the app: sections down the left, the
 * chosen one on the right. `/settings?section=transcription` opens a section
 * directly (the home page's setup line and the command bar link here).
 */
import { Suspense, useEffect, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { invoke } from '@tauri-apps/api/core';
import { AudioLines, Cpu, FileAudio, FlaskConical, Info, Mic, Radar, Settings2, ShieldCheck, Sparkles, type LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useI18n, type MessageKey } from '@/i18n';
import { useConfig } from '@/contexts/ConfigContext';
import { useImportDialog } from '@/contexts/ImportDialogContext';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { PreferenceSettings } from '@/components/PreferenceSettings';
import { UiLanguagePicker } from '@/components/settings/UiLanguagePicker';
import { RecordingSettings } from '@/components/RecordingSettings';
import { TranscriptSettings } from '@/components/TranscriptSettings';
import { LanguageSelection } from '@/components/LanguageSelection';
import { DiarizationSettings } from '@/components/DiarizationSettings';
import { SummaryModelSettings } from '@/components/SummaryModelSettings';
import { MeetingDetectionSettings } from '@/components/MeetingDetectionSettings';
import { MeetingAccessSettings } from '@/components/MeetingAccessSettings';
import { OptionalModelDownloads } from '@/components/OptionalModelDownloads';
import { LocalStackStatus } from '@/components/LocalStackStatus';
import { AboutSettings } from '@/components/AboutSettings';
import { LabsSettings } from '@/components/LabsSettings';
import { AppAudioCard } from '@/components/recording/AppAudioSource';

type SectionId = 'general' | 'recording' | 'transcription' | 'summaries' | 'detection' | 'local' | 'access' | 'labs' | 'about';

const SECTIONS: Array<{ id: SectionId; label: MessageKey; hint: MessageKey; description: MessageKey; icon: LucideIcon }> = [
  { id: 'general', label: 'settings.generalLabel', hint: 'settings.generalHint', description: 'settings.generalDescription', icon: Settings2 },
  { id: 'recording', label: 'settings.recordingLabel', hint: 'settings.recordingHint', description: 'settings.recordingDescription', icon: Mic },
  { id: 'transcription', label: 'settings.transcriptionLabel', hint: 'settings.transcriptionHint', description: 'settings.transcriptionDescription', icon: AudioLines },
  { id: 'summaries', label: 'settings.summariesLabel', hint: 'settings.summariesHint', description: 'settings.summariesDescription', icon: Sparkles },
  { id: 'detection', label: 'settings.detectionLabel', hint: 'settings.detectionHint', description: 'settings.detectionDescription', icon: Radar },
  { id: 'local', label: 'settings.localLabel', hint: 'settings.localHint', description: 'settings.localDescription', icon: Cpu },
  { id: 'access', label: 'access.title', hint: 'settings.accessHint', description: 'settings.accessDescription', icon: ShieldCheck },
  { id: 'labs', label: 'settings.labsLabel', hint: 'settings.labsHint', description: 'settings.labsDescription', icon: FlaskConical },
  { id: 'about', label: 'settings.aboutLabel', hint: 'settings.aboutHint', description: 'settings.aboutDescription', icon: Info },
];

/** Older links used tab names. */
const LEGACY_TABS: Record<string, SectionId> = {
  general: 'general',
  recording: 'recording',
  Transcriptionmodels: 'transcription',
  summaryModels: 'summaries',
  meetingDetection: 'detection',
  localStack: 'local',
  labs: 'labs',
  about: 'about',
};

const isSection = (value: string | null): value is SectionId => !!value && SECTIONS.some((section) => section.id === value);

function ImportCard() {
  const { t } = useI18n();
  const { openImportDialog } = useImportDialog();
  return (
    <div className="flex flex-wrap items-center gap-4 rounded-2xl border border-af-border bg-af-panel-2/40 p-5">
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-af-accent/[0.12] text-af-accent">
        <FileAudio className="h-5 w-5" />
      </span>
      <div className="min-w-0 flex-1">
        <h3 className="text-[15px] font-semibold text-af-text">{t('settings.importTitle')}</h3>
        <p className="mt-0.5 text-[13px] leading-relaxed text-af-text-3">
          {t('settings.importDescription')}
        </p>
      </div>
      <Button variant="secondary" size="sm" onClick={() => openImportDialog()}>
        {t('common.chooseFile')}
      </Button>
    </div>
  );
}

function SettingsInner() {
  const { t } = useI18n();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { transcriptModelConfig, setTranscriptModelConfig } = useConfig();
  const [active, setActive] = useState<SectionId>(() => {
    const requested = params.get('section');
    return isSection(requested) ? requested : 'general';
  });

  useEffect(() => {
    const requested = params.get('section');
    if (isSection(requested)) {
      setActive(requested);
      return;
    }
    const legacy = sessionStorage.getItem('meetily-settings-tab');
    if (legacy) {
      sessionStorage.removeItem('meetily-settings-tab');
      if (LEGACY_TABS[legacy]) setActive(LEGACY_TABS[legacy]);
    }
  }, [params]);

  useEffect(() => {
    invoke<{ provider?: string; model?: string; apiKey?: string | null } | null>('api_get_transcript_config')
      .then((config) => {
        if (!config) return;
        setTranscriptModelConfig({
          provider: (config.provider || 'localWhisper') as typeof transcriptModelConfig.provider,
          model: config.model || 'large-v3',
          apiKey: config.apiKey || null,
        });
      })
      .catch((error) => console.error('Failed to load transcript config:', error));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [setTranscriptModelConfig]);

  const choose = (id: SectionId) => {
    setActive(id);
    router.replace(`${pathname}?section=${id}`, { scroll: false });
  };

  const section = SECTIONS.find((entry) => entry.id === active) ?? SECTIONS[0];

  return (
    <div className="flex h-full min-h-0 flex-col bg-af-panel pane-lg:flex-row">
      <nav aria-label={t('settings.navLabel')} className="flex shrink-0 items-center justify-between gap-4 border-b border-af-border px-5 py-3 pane-lg:block pane-lg:w-56 pane-lg:overflow-y-auto pane-lg:border-b-0 pane-lg:border-r pane-lg:px-3 pane-lg:py-6">
        <h1 className="text-lg font-semibold tracking-tight text-af-text pane-lg:px-3">{t('settings.title')}</h1>
        <div className="w-52 pane-lg:hidden">
          <Select value={active} onValueChange={(id) => { if (isSection(id)) choose(id); }}>
            <SelectTrigger aria-label={t('settings.navLabel')}><SelectValue /></SelectTrigger>
            <SelectContent>
              {SECTIONS.map(({ id, label }) => <SelectItem key={id} value={id}>{t(label)}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <ul className="mt-4 hidden space-y-1 pane-lg:block">
          {SECTIONS.map(({ id, label, hint, icon: Icon }) => {
            const selected = id === active;
            return (
              <li key={id}>
                <button
                  type="button"
                  onClick={() => choose(id)}
                  aria-current={selected ? 'page' : undefined}
                  className={cn(
                    'group/nav flex w-full items-start gap-2.5 rounded-lg px-3 py-2.5 text-left',
                    selected ? 'bg-af-accent/[0.13] text-af-accent' : 'text-af-text-2 hover:bg-af-hover hover:text-af-text',
                  )}
                >
                  <Icon className={cn('mt-0.5 h-4 w-4 shrink-0', selected ? 'text-af-accent' : 'text-af-text-3 group-hover/nav:text-af-text-2')} />
                  <span className="min-w-0">
                    <span className="block text-[13px] font-semibold">{t(label)}</span>
                    <span className="mt-0.5 block text-[11px] leading-4 text-af-text-3">{t(hint)}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </nav>

      <section key={section.id} aria-labelledby="settings-section" className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl px-5 pb-12 pt-4 pane-lg:px-8 pane-lg:pt-6">
          <header className="mb-4 pane-lg:mb-6">
            <h2 id="settings-section" className="sr-only text-2xl font-semibold tracking-tight text-af-text pane-lg:not-sr-only">{t(section.label)}</h2>
            <p className="text-sm text-af-text-3 pane-lg:mt-1">{t(section.description)}</p>
          </header>
          <div className="af-settings space-y-5">
            {active === 'general' && (
              <>
                <UiLanguagePicker />
                <PreferenceSettings />
              </>
            )}
            {active === 'recording' && (
              <>
                <RecordingSettings />
                <AppAudioCard />
                <ImportCard />
              </>
            )}
            {active === 'transcription' && (
              <>
                <div className="rounded-2xl border border-af-border bg-af-panel-2/40 p-5">
                  <LanguageSelection />
                </div>
                <TranscriptSettings transcriptModelConfig={transcriptModelConfig} setTranscriptModelConfig={setTranscriptModelConfig} />
                <DiarizationSettings />
                <OptionalModelDownloads allowUninstall />
              </>
            )}
            {active === 'summaries' && <SummaryModelSettings />}
            {active === 'detection' && <MeetingDetectionSettings />}
            {active === 'local' && <LocalStackStatus />}
            {active === 'access' && <MeetingAccessSettings />}
            {active === 'labs' && <LabsSettings />}
            {active === 'about' && <AboutSettings />}
          </div>
        </div>
      </section>
    </div>
  );
}

export default function SettingsPage() {
  return (
    <Suspense fallback={<div className="h-full bg-af-panel" />}>
      <SettingsInner />
    </Suspense>
  );
}
