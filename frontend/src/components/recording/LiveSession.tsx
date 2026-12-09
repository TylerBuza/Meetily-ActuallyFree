'use client';

/**
 * The recorder while a call is on: a header with the meeting's title, group
 * and the people heard so far, the live transcript, and the Speakers | Notes
 * | Ask AI panel. The record card floats over the transcript column.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Copy, Globe, PanelRight } from 'lucide-react';
import { LANGUAGES } from '@/constants/languages';
import { cn } from '@/lib/utils';
import { useTranscripts } from '@/contexts/TranscriptContext';
import { useRecordingState } from '@/contexts/RecordingStateContext';
import { useConfig } from '@/contexts/ConfigContext';
import { useWorkspace } from '@/contexts/WorkspaceContext';
import { useSidebar } from '@/components/Sidebar/SidebarProvider';
import { usePendingGroup } from '@/hooks/usePendingGroup';
import { VirtualizedTranscriptView } from '@/components/VirtualizedTranscriptView';
import { SpeakerIdentityDialog } from '@/components/people/SpeakerIdentityDialog';
import { GroupPicker } from '@/components/groups/GroupBits';
import { Button } from '@/components/ui/button';
import { AvatarStack } from '@/components/ui/avatar';
import { EditableTitle } from '@/components/ui/editable-title';
import { Hint } from '@/components/ui/tooltip';
import { useRecordingClock } from '@/components/recording/RecordingPill';
import { LivePanel, type LivePanelTab } from '@/components/recording/LivePanel';
import { automaticTitle, onLiveSessionChange, readLiveTitle, writeLiveTitle, type LiveTitle } from '@/lib/live-session';
import { formatClock } from '@/lib/dates';
import type { LiveLine } from '@/lib/live-context';
import { speakerKey, replaceSpeakerComponent } from '@/utils/speakerUtils';

const PANEL_KEY = 'af-live-panel-open';
const PANEL_WIDTH = 340;
/** Narrower than this and the panel opens over the transcript instead of beside it. */
const MIN_TRANSCRIPT_WIDTH = 480;
/** Room under the last line for the floating record card. */
const RECORD_CARD_CLEARANCE = 150;
const isGeneric = (name: string) => /^speaker \d+$/i.test(name.trim());

export function LiveSession({
  isProcessingStop,
  isStopping,
  onLanguageSettings,
}: {
  isProcessingStop: boolean;
  isStopping: boolean;
  onLanguageSettings: () => void;
}) {
  const {
    transcripts,
    detectedSpeakers,
    renameSpeaker,
    reassignSegment,
    mergeSpeakers,
    copyTranscript,
    meetingTitle,
    setMeetingTitle,
  } = useTranscripts();
  const { isRecording, isPaused } = useRecordingState();
  const { transcriptModelConfig, selectedLanguage } = useConfig();
  const { groupById } = useWorkspace();
  const { meetings } = useSidebar();
  const [pendingGroup, chooseGroup] = usePendingGroup();
  const elapsed = useRecordingClock();

  const [live, setLive] = useState<LiveTitle | null>(null);
  const [panelOpen, setPanelOpen] = useState(true);
  const [tab, setTab] = useState<LivePanelTab>('speakers');
  const [identity, setIdentity] = useState<{ speaker: string; transcriptId: string | null } | null>(null);
  const [highlight, setHighlight] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  const [overlayOpen, setOverlayOpen] = useState(false);
  const [detectedLanguage, setDetectedLanguage] = useState<string | null>(null);

  const isParakeet = transcriptModelConfig.provider === 'parakeet';
  const isAutoLanguage = isParakeet || selectedLanguage === 'auto' || selectedLanguage === 'auto-translate';

  // Detect the spoken language from recent live transcript lines while in auto mode.
  useEffect(() => {
    if (!isAutoLanguage || transcripts.length === 0) {
      setDetectedLanguage(null);
      return;
    }
    let cancelled = false;
    const recentTexts = transcripts
      .slice(-20)
      .map((line) => line.text.trim())
      .filter(Boolean);
    if (recentTexts.length === 0) return;

    invoke<{ language: string | null }>('api_detect_transcript_summary_language', {
      transcriptTexts: recentTexts,
    })
      .then((res) => {
        if (!cancelled && res.language) {
          setDetectedLanguage(res.language);
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [isAutoLanguage, transcripts.length]);

  const languageBadge = useMemo(() => {
    const selectedName =
      LANGUAGES.find((lang) => lang.code === selectedLanguage)?.name ?? selectedLanguage.toUpperCase();
    const detectedUpper = detectedLanguage ? detectedLanguage.toUpperCase() : null;
    const detectedName = detectedLanguage
      ? (LANGUAGES.find((lang) => lang.code === detectedLanguage)?.name ?? detectedUpper)
      : null;

    if (isParakeet) {
      return {
        label: detectedUpper ? `Auto · ${detectedUpper}` : 'Auto',
        hint: detectedName
          ? `Live: Parakeet Auto (detected: ${detectedName}) · Post-call/Whisper: ${selectedName}`
          : `Live: Parakeet Auto · Post-call/Whisper: ${selectedName}`,
      };
    }
    if (selectedLanguage === 'auto-translate') {
      return {
        label: 'Auto → EN',
        hint: 'Translating live transcript to English — click to change',
      };
    }
    if (selectedLanguage === 'auto') {
      return {
        label: detectedUpper ? `Auto · ${detectedUpper}` : 'Auto',
        hint: detectedName
          ? `Transcription language: Auto (detected: ${detectedName}) — click to change`
          : 'Transcription language: Auto — click to change',
      };
    }
    return {
      label: selectedLanguage.toUpperCase(),
      hint: `Transcription language: ${selectedName} — click to change`,
    };
  }, [isParakeet, selectedLanguage, detectedLanguage]);

  useEffect(() => {
    const element = rootRef.current;
    if (!element) return;
    const read = () => setNarrow(element.clientWidth < PANEL_WIDTH + MIN_TRANSCRIPT_WIDTH);
    read();
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const sync = () => setLive(readLiveTitle());
    sync();
    return onLiveSessionChange(sync);
  }, []);

  // Open unless you closed it last time.
  useEffect(() => {
    try {
      setPanelOpen(localStorage.getItem(PANEL_KEY) !== '0');
    } catch {
      setPanelOpen(true);
    }
  }, []);

  const docked = panelOpen && !narrow;
  const shown = narrow ? overlayOpen : panelOpen;

  const showPanel = (next: LivePanelTab) => {
    setTab(next);
    if (narrow) setOverlayOpen(true);
    else setPanelOpen(true);
  };

  const togglePanel = () => {
    if (narrow) {
      setOverlayOpen((open) => !open);
      return;
    }
    setPanelOpen((open) => {
      try {
        localStorage.setItem(PANEL_KEY, open ? '0' : '1');
      } catch {
        // Only this session remembers it.
      }
      return !open;
    });
  };

  // The floating record card centres itself over the transcript column.
  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty('--af-speakers-width', docked ? `${PANEL_WIDTH}px` : '0px');
    return () => {
      root.style.removeProperty('--af-speakers-width');
    };
  }, [docked]);

  const title = live?.title ?? meetingTitle;
  const existingTitles = useMemo(() => meetings.map((meeting) => meeting.title), [meetings]);

  const rename = (next: string) => {
    writeLiveTitle({ title: next, manual: true, startedAt: live?.startedAt ?? Date.now() });
    setMeetingTitle(next);
    return true;
  };

  // Picking a group mid-call also retitles the meeting, unless you named it yourself.
  const changeGroup = (groupId: string | null, name?: string) => {
    chooseGroup(groupId, name);
    if (!live || live.manual) return;
    const groupName = groupId ? groupById(groupId)?.name ?? name ?? null : null;
    const next = automaticTitle(new Date(live.startedAt), groupName, existingTitles);
    writeLiveTitle({ ...live, title: next });
    setMeetingTitle(next);
  };

  const segments = useMemo(
    () =>
      transcripts.map((t) => ({
        id: t.id,
        timestamp: t.audio_start_time ?? 0,
        endTime: t.audio_end_time,
        text: t.text,
        confidence: t.confidence,
        speaker: t.speaker,
      })),
    [transcripts],
  );
  const lines = useMemo<LiveLine[]>(
    () => transcripts.map((t) => ({ id: t.id, time: t.audio_start_time ?? 0, speaker: t.speaker, text: t.text })),
    [transcripts],
  );

  const named = detectedSpeakers.filter((speaker) => !speaker.isUser && !isGeneric(speaker.name)).map((speaker) => speaker.name);
  const unnamed = detectedSpeakers.filter((speaker) => isGeneric(speaker.name)).length;

  /** A free "Speaker N" label, for when a name is removed. */
  const genericLabel = useCallback(() => {
    const used = new Set(detectedSpeakers.map((speaker) => speaker.name.trim().toLowerCase()));
    let index = 1;
    while (used.has(`speaker ${index}`)) index++;
    return `Speaker ${index}`;
  }, [detectedSpeakers]);

  const jumpTo = (lineId: string) => {
    setHighlight(null);
    requestAnimationFrame(() => setHighlight(lineId));
  };

  return (
    <div ref={rootRef} className="relative flex h-full min-w-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="shrink-0 border-b border-af-border px-5 pb-3 pt-4">
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <EditableTitle value={title} onCommit={rename} label="Meeting title" />
              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-af-text-3">
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <span
                    className={cn(
                      'h-2 w-2 rounded-full',
                      isStopping ? 'bg-af-text-4' : isPaused ? 'bg-af-warning' : 'animate-af-breathe bg-af-record',
                    )}
                  />
                  <span className={isStopping ? 'text-af-text-3' : isPaused ? 'text-af-warning' : 'text-af-record'}>
                    {isStopping || isProcessingStop ? 'Finishing' : isPaused ? 'Paused' : 'Recording'}
                  </span>
                  <span className="tabular-nums text-af-text-3">{formatClock(elapsed)}</span>
                </span>
                <GroupPicker value={pendingGroup?.id ?? null} onChange={changeGroup} placeholder="Add to group" />
                {detectedSpeakers.length > 0 && (
                  <button
                    type="button"
                    onClick={() => showPanel('speakers')}
                    className="flex items-center gap-2 rounded-md px-1 py-0.5 transition-colors hover:bg-af-hover hover:text-af-text-2"
                  >
                    {named.length > 0 && <AvatarStack names={named} max={4} size="sm" />}
                    <span>
                      {[
                        named.length > 0 ? `${named.length} named` : null,
                        unnamed > 0 ? `${unnamed} to name` : null,
                      ]
                        .filter(Boolean)
                        .join(' · ') || 'Just you so far'}
                    </span>
                  </button>
                )}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <Hint label={languageBadge.hint}>
                <Button variant="ghost" size="sm" onClick={onLanguageSettings} className="gap-1.5 text-xs font-medium">
                  <Globe className="h-3.5 w-3.5" />
                  <span>{languageBadge.label}</span>
                </Button>
              </Hint>
              <Hint label="Copy transcript">
                <Button variant="ghost" size="icon-sm" onClick={copyTranscript} disabled={transcripts.length === 0} aria-label="Copy transcript">
                  <Copy />
                </Button>
              </Hint>
              <Hint label={shown ? 'Hide the side panel' : 'Speakers, notes and Ask AI'}>
                <Button
                  variant={shown ? 'soft' : 'ghost'}
                  size="icon-sm"
                  onClick={togglePanel}
                  aria-pressed={shown}
                  aria-label="Toggle the side panel"
                >
                  <PanelRight />
                </Button>
              </Hint>
            </div>
          </div>
        </header>

        <div className="min-h-0 flex-1">
          <VirtualizedTranscriptView
            segments={segments}
            isRecording={isRecording}
            isPaused={isPaused}
            isProcessing={isProcessingStop}
            isStopping={isStopping}
            enableStreaming={isRecording && !isPaused}
            showConfidence
            onRenameSpeaker={(speaker, segmentId) => setIdentity({ speaker, transcriptId: segmentId || null })}
            onMergeSpeaker={(speaker) => setIdentity({ speaker, transcriptId: null })}
            highlightSegmentId={highlight}
            bottomInset={RECORD_CARD_CLEARANCE}
          />
        </div>
      </div>

      {narrow && overlayOpen && (
        <button
          type="button"
          aria-label="Close the side panel"
          onClick={() => setOverlayOpen(false)}
          className="absolute inset-0 z-40 bg-[var(--af-scrim-color)] animate-in fade-in-0"
        />
      )}
      <aside
        aria-label="Speakers, notes and Ask AI"
        aria-hidden={!shown}
        className={cn(
          'h-full shrink-0 overflow-hidden bg-af-panel motion-reduce:transition-none',
          narrow
            ? cn(
                'absolute inset-y-0 right-0 z-50 max-w-[92%] border-l border-af-border shadow-2xl transition-transform duration-300 ease-af',
                overlayOpen ? 'translate-x-0' : 'pointer-events-none translate-x-full',
              )
            : cn(
                'border-l transition-[width,border-color] duration-[400ms] ease-af',
                docked ? 'border-af-border' : 'pointer-events-none border-transparent',
              ),
        )}
        style={{ width: narrow ? PANEL_WIDTH : docked ? PANEL_WIDTH : 0 }}
      >
        <div className="h-full" style={{ width: PANEL_WIDTH, maxWidth: '100%' }}>
          <LivePanel
            tab={tab}
            onTabChange={setTab}
            speakers={detectedSpeakers}
            lines={lines}
            sessionKey={String(live?.startedAt ?? 'current')}
            onIdentify={(speaker) => setIdentity({ speaker, transcriptId: null })}
            onMarkMe={(speaker) => renameSpeaker(speaker, 'You')}
            onJumpTo={jumpTo}
          />
        </div>
      </aside>

      <SpeakerIdentityDialog
        open={identity !== null}
        onOpenChange={(open) => !open && setIdentity(null)}
        speaker={identity?.speaker ?? null}
        transcriptId={identity?.transcriptId}
        speakers={detectedSpeakers.map((speaker) => speaker.name)}
        onRenameLive={(from, to, scope) => {
          const target = to.trim() || genericLabel();
          if (scope === 'line' && identity?.transcriptId) reassignSegment(identity.transcriptId, replaceSpeakerComponent(identity.speaker, from, target));
          else renameSpeaker(from, target);
        }}
        onMerge={(source, target) => mergeSpeakers(source, target)}
        colorIndexOf={(label) => detectedSpeakers.find((speaker) => speaker.name === label)?.colorIndex}
      />

    </div>
  );
}

