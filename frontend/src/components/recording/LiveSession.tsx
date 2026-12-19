'use client';

/**
 * The recorder while a call is on: a header with the meeting's title, group
 * and the people heard so far, the live transcript, and the Speakers | Notes
 * | Ask AI panel. The record card floats over the transcript column.
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Copy, Globe, PanelRight, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useTranscripts } from '@/contexts/TranscriptContext';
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
const RECORD_CARD_CLEARANCE = 120;
const isGeneric = (name: string) => /^speaker \d+$/i.test(name.trim());

// Keep the twice-per-second recording clock independent of the virtualizer and
// the mounted notes editor. Pause and Stop still update the whole session.
function ElapsedTime() {
  const elapsed = useRecordingClock();
  return <span className="tabular-nums text-af-text-2">{formatClock(elapsed)}</span>;
}

export const LiveSession = memo(function LiveSession({
  isRecording,
  isPaused,
  isProcessingStop,
  isStopping,
  onLanguageSettings,
}: {
  isRecording: boolean;
  isPaused: boolean;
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
  const { transcriptModelConfig } = useConfig();
  const { groupById } = useWorkspace();
  const { meetings } = useSidebar();
  const [pendingGroup, chooseGroup] = usePendingGroup();

  const [live, setLive] = useState<LiveTitle | null>(null);
  const [panelOpen, setPanelOpen] = useState(() => {
    try {
      return localStorage.getItem(PANEL_KEY) !== '0';
    } catch {
      return true;
    }
  });
  const [tab, setTab] = useState<LivePanelTab>('speakers');
  const [identity, setIdentity] = useState<{ speaker: string; transcriptId: string | null } | null>(null);
  const identifySpeaker = useCallback((speaker: string, segmentId?: string) => {
    setIdentity({ speaker, transcriptId: segmentId || null });
  }, []);
  const [highlight, setHighlight] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const [narrow, setNarrow] = useState(false);
  const [overlayOpen, setOverlayOpen] = useState(false);

  useLayoutEffect(() => {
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

  const docked = panelOpen && !narrow;
  const overlay = narrow && overlayOpen;
  const shown = overlay || docked;

  // Keep live notes mounted across panel toggles without leaving invisible
  // controls in the keyboard order.
  useLayoutEffect(() => {
    const hadPanelFocus = panelRef.current?.contains(document.activeElement);
    if (transcriptRef.current) transcriptRef.current.inert = overlay;
    if (panelRef.current) panelRef.current.inert = !shown;
    if (overlay) panelRef.current?.querySelector<HTMLButtonElement>('[role=tab][aria-selected=true]')?.focus();
    if (!shown && hadPanelFocus) toggleRef.current?.focus();
    if (!narrow) setOverlayOpen(false);
  }, [shown, narrow, overlay]);

  const closeOverlay = () => {
    setOverlayOpen(false);
    if (transcriptRef.current) transcriptRef.current.inert = false;
    toggleRef.current?.focus({ preventScroll: true });
  };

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
  useLayoutEffect(() => {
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
    if (overlay) closeOverlay();
    setHighlight(null);
    requestAnimationFrame(() => setHighlight(lineId));
  };

  return (
    <div ref={rootRef} className="relative flex h-full min-w-0 flex-1">
      <div ref={transcriptRef} className="flex min-w-0 flex-1 flex-col">
        <header className="shrink-0 border-b border-af-border px-4 pb-3 pt-3 pane-md:px-5">
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <EditableTitle value={title} onCommit={rename} label="Meeting title" />
              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-af-text-3">
                <span className={cn(
                  'inline-flex items-center gap-1.5 rounded-md px-2 py-1 font-semibold',
                  isStopping ? 'bg-af-hover' : isPaused ? 'bg-af-warning/10' : 'bg-af-record/10',
                )}>
                  <span
                    className={cn(
                      'h-2 w-2 rounded-full',
                      isStopping ? 'bg-af-text-4' : isPaused ? 'bg-af-warning' : 'bg-af-record',
                    )}
                  />
                  <span className={isStopping ? 'text-af-text-3' : isPaused ? 'text-af-warning' : 'text-af-record'}>
                    {isStopping || isProcessingStop ? 'Finishing' : isPaused ? 'Paused' : 'Recording'}
                  </span>
                  <ElapsedTime />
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
              {transcriptModelConfig.provider === 'localWhisper' && (
                <Hint label="Language">
                  <Button variant="ghost" size="icon-sm" aria-label="Language" onClick={onLanguageSettings}>
                    <Globe />
                  </Button>
                </Hint>
              )}
              <Hint label="Copy transcript">
                <Button variant="ghost" size="icon-sm" onClick={copyTranscript} disabled={transcripts.length === 0} aria-label="Copy transcript">
                  <Copy />
                </Button>
              </Hint>
              <Hint label={shown ? 'Hide the side panel' : 'Speakers, notes and Ask AI'}>
                <Button
                  ref={toggleRef}
                  variant={shown ? 'soft' : 'ghost'}
                  size="icon-sm"
                  onClick={togglePanel}
                  aria-expanded={shown}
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
            showConfidence
            onRenameSpeaker={identifySpeaker}
            onMergeSpeaker={identifySpeaker}
            highlightSegmentId={highlight}
            bottomInset={RECORD_CARD_CLEARANCE}
          />
        </div>
      </div>

      {overlay && (
        <div
          aria-hidden
          onClick={closeOverlay}
          className="absolute inset-0 z-40 bg-[var(--af-scrim-color)] animate-in fade-in-0 duration-150"
        />
      )}
      <aside
        ref={panelRef}
        aria-label="Speakers, notes and Ask AI"
        aria-hidden={!shown}
        onKeyDown={(event) => {
          if (overlay && event.key === 'Escape' && !event.defaultPrevented) closeOverlay();
        }}
        className={cn(
          'flex shrink-0 flex-col overflow-hidden bg-af-panel',
          narrow
            ? cn(
                'absolute right-0 top-0 z-50 max-w-[92%] rounded-bl-2xl border-b border-l border-af-border-strong shadow-lg',
                overlayOpen ? 'animate-in fade-in-0 slide-in-from-right-2 duration-150' : 'hidden',
              )
            : cn(
                'h-full border-l transition-[width,border-color] duration-150 ease-af',
                docked ? 'border-af-border' : 'pointer-events-none border-transparent',
              ),
        )}
        // Clearing the recorder also keeps Stop and Pause in the keyboard
        // order while the tray of tools is open on a compact window.
        style={{ width: narrow || docked ? PANEL_WIDTH : 0, bottom: narrow ? RECORD_CARD_CLEARANCE : undefined }}
      >
        {overlay && (
          <div className="flex shrink-0 items-center justify-between pl-4 pr-2 pt-1.5">
            <span className="text-sm font-semibold text-af-text">Meeting tools</span>
            <Button size="icon-sm" variant="ghost" onClick={closeOverlay} aria-label="Close the side panel"><X /></Button>
          </div>
        )}
        <div className="min-h-0 flex-1" style={{ width: narrow ? '100%' : PANEL_WIDTH - 1 }}>
          <LivePanel
            tab={tab}
            isStopping={isStopping || isProcessingStop}
            onTabChange={setTab}
            speakers={detectedSpeakers}
            lines={lines}
            sessionKey={String(live?.startedAt ?? 'current')}
            onIdentify={identifySpeaker}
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
});

