'use client';

/**
 * One header for a meeting: the title (edit in place), when it happened, its
 * group, the people who spoke (click one to name or open them), Export, and a
 * ⋯ menu for everything else.
 */
import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { invoke } from '@tauri-apps/api/core';
import { toast } from 'sonner';
import {
  AudioLines,
  ClipboardCopy,
  Download,
  FileText,
  FolderOpen,
  MoreHorizontal,
  Trash2,
  UserRound,
  Users,
  Wand2,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Avatar } from '@/components/ui/avatar';
import { Hint } from '@/components/ui/tooltip';
import { Spinner } from '@/components/ui/spinner';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { EditableTitle } from '@/components/ui/editable-title';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { GroupPicker } from '@/components/groups/GroupBits';
import { RetranscribeDialog } from '@/components/MeetingDetails/RetranscribeDialog';
import { useConfig } from '@/contexts/ConfigContext';
import { formatDuration, formatTime, formatWeekdayDate, parseDate } from '@/lib/dates';
import { timeRange } from '@/lib/meeting-titles';
import { deleteMeetings } from '@/lib/meeting-actions';
import { useUserName } from '@/hooks/useUserName';
import { isUnnamedSpeaker, isUserSpeaker } from '@/utils/speakerUtils';
import { useDiarizationEngine } from '@/hooks/useDiarizationEngine';
import { finished, statusText, usePostCallJobs } from '@/contexts/PostCallJobsContext';

export interface MeetingHeaderProps {
  meetingId: string;
  title: string;
  createdAt?: string;
  durationSeconds?: number;
  folderPath?: string | null;
  groupId: string | null;
  onGroupChange: (groupId: string | null) => void;
  onRename: (title: string) => Promise<boolean>;
  /** Speaker labels in this meeting, most talkative first. */
  people: string[];
  onPersonClick: (label: string, anchor: HTMLElement) => void;
  onExport: () => void;
  onCopyTranscript: () => void;
  onCopySummary: () => void;
  hasSummary: boolean;
  onOpenFolder: () => void;
  /** After speakers are re-identified or the transcript is enhanced. */
  onTranscriptChanged: () => Promise<void> | void;
}

export function MeetingHeader({
  meetingId,
  title,
  createdAt,
  durationSeconds,
  folderPath,
  groupId,
  onGroupChange,
  onRename,
  people,
  onPersonClick,
  onExport,
  onCopyTranscript,
  onCopySummary,
  hasSummary,
  onOpenFolder,
  onTranscriptChanged,
}: MeetingHeaderProps) {
  const router = useRouter();
  const userName = useUserName();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [identifyOpen, setIdentifyOpen] = useState(false);
  const [expected, setExpected] = useState('');
  // Nemotron finds the speaker count itself; only pyannote takes a count.
  const { engine, isNemotron, error: engineError } = useDiarizationEngine(identifyOpen);
  const [identifying, setIdentifying] = useState(false);
  const [diarizeAvailable, setDiarizeAvailable] = useState(false);
  const [enhanceOpen, setEnhanceOpen] = useState(false);
  const jobs = usePostCallJobs();
  const activeJob = jobs?.snapshot?.jobs.find(job => job.meetingId === meetingId && !finished(job));
  const processing = identifying || !!activeJob || !!jobs?.admitting.has(meetingId);

  useEffect(() => {
    invoke<boolean>('diarization_models_available').then(setDiarizeAvailable).catch(() => setDiarizeAvailable(false));
  }, []);

  const start = parseDate(createdAt);
  const end = start && durationSeconds ? new Date(start.getTime() + durationSeconds * 1000) : null;
  const when = start
    ? `${formatWeekdayDate(start, start.getFullYear() !== new Date().getFullYear())} · ${end ? timeRange(start, end) : formatTime(start)}`
    : null;

  const identify = useCallback(async () => {
    const count = parseInt(expected, 10);
    setIdentifyOpen(false);
    setIdentifying(true);
    const toastId = toast.loading('Identifying speakers…', { description: 'Analyzing the recording on this device.' });
    try {
      const result = await invoke<{ num_speakers: number; labeled: number }>('diarize_meeting', {
        meetingId,
        numSpeakers: !isNemotron && Number.isFinite(count) && count > 0 ? count : null,
      });
      toast.success(result.num_speakers > 0 ? `Found ${result.num_speakers} speaker${result.num_speakers === 1 ? '' : 's'}` : 'No speakers detected', {
        id: toastId,
        description: `${result.labeled} lines labelled.`,
      });
      await onTranscriptChanged();
    } catch (error) {
      toast.error('Speaker identification failed', { id: toastId, description: error instanceof Error ? error.message : String(error) });
    } finally {
      setIdentifying(false);
    }
  }, [expected, isNemotron, meetingId, onTranscriptChanged]);

  return (
    <header className="shrink-0 border-b border-af-border px-4 py-2.5 pane-md:px-6 pane-md:py-3">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1">
        <div className="contents">
          <EditableTitle value={title} onCommit={onRename} label="Meeting title" className="pane-md:text-xl" />
          <div className="col-span-full flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-af-text-3">
            {when && <span className="tabular-nums">{when}</span>}
            {durationSeconds ? <span className="tabular-nums">{formatDuration(durationSeconds)}</span> : null}
            <GroupPicker value={groupId} onChange={onGroupChange} placeholder="Add to group" />
            {activeJob && <span className="text-af-accent">
              {statusText[activeJob.status]}{activeJob.started ? ` · ${activeJob.progress}%` : ''}
            </span>}
          </div>
          {people.length > 0 && (
            <ul aria-label="People in this meeting" className="col-span-full -ml-1 flex min-w-0 items-center gap-1 overflow-x-auto px-1 py-1">
              {people.map((label) => {
                const unnamed = isUnnamedSpeaker(label);
                return (
                  <li key={label} className="flex min-w-[4.25rem]">
                    <button
                      type="button"
                      onClick={(event) => onPersonClick(label, event.currentTarget)}
                      aria-label={isUserSpeaker(label) ? 'You' : label}
                      title={unnamed ? 'Review lines or name this speaker' : label}
                      className={cn(
                        'inline-flex h-7 min-w-0 max-w-[14rem] items-center gap-1.5 rounded-full bg-af-panel-2 py-0.5 pl-0.5 pr-2.5 text-xs font-medium hover:bg-af-active',
                        unnamed ? 'text-af-text-3 hover:text-af-text-2' : 'text-af-text-2 hover:text-af-text',
                      )}
                    >
                      {unnamed ? (
                        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-dashed border-af-border-strong text-af-text-4">
                          <UserRound className="h-3.5 w-3.5" />
                        </span>
                      ) : (
                        <Avatar name={isUserSpeaker(label) ? userName || 'You' : label} size="sm" />
                      )}
                      <span className="truncate">{isUserSpeaker(label) ? 'You' : label}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <div className="col-start-2 row-start-1 flex shrink-0 items-center gap-1.5">
          {identifying && (
            <span className="mr-1 flex items-center gap-1.5 text-xs text-af-text-3">
              <Spinner size={13} /> Identifying…
            </span>
          )}
          <Button variant="secondary" size="sm" onClick={onExport}>
            <Download />
            Export
          </Button>
          <DropdownMenu>
            <Hint label="More">
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon-sm" aria-label="More meeting actions">
                  <MoreHorizontal />
                </Button>
              </DropdownMenuTrigger>
            </Hint>
            <DropdownMenuContent align="end" className="w-60">
              <DropdownMenuItem onSelect={onCopyTranscript}>
                <ClipboardCopy />
                Copy transcript
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={onCopySummary} disabled={!hasSummary}>
                <FileText />
                Copy summary
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={onOpenFolder}>
                <FolderOpen />
                Open recording folder
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              {diarizeAvailable && (
                <DropdownMenuItem
                  onSelect={() => {
                    setExpected('');
                    setIdentifyOpen(true);
                  }}
                  disabled={processing}
                >
                  <Users />
                  Identify speakers again
                </DropdownMenuItem>
              )}
              {folderPath && (
                <DropdownMenuItem disabled={processing} onSelect={() => setEnhanceOpen(true)}>
                  <Wand2 />
                  {activeJob ? 'In transcription queue' : 'Enhance transcript'}
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="danger" onSelect={() => setConfirmDelete(true)}>
                <Trash2 />
                Delete meeting…
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        variant="danger"
        title="Delete this meeting?"
        description="The transcript, summary, notes, and action items are removed. Audio files stay in your recordings folder."
        confirmLabel="Delete"
        onConfirm={async () => {
          const deleted = await deleteMeetings([meetingId]);
          if (deleted.includes(meetingId)) router.push('/');
        }}
      />

      <Dialog open={identifyOpen} onOpenChange={setIdentifyOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AudioLines className="h-4 w-4 text-af-accent" />
              Identify speakers again
            </DialogTitle>
            <DialogDescription>
              {isNemotron
                ? 'Nemotron finds up to 8 speakers on its own and refines the live labels from the full recording.'
                : 'How many people spoke, including you? Leave it blank to let the app decide.'}
            </DialogDescription>
          </DialogHeader>
          {engineError ? (
            <p role="alert" className="text-sm text-af-danger">{engineError}</p>
          ) : !engine ? (
            <p role="status" className="text-sm text-af-text-3">Loading speaker settings…</p>
          ) : !isNemotron && (
          <div className="space-y-3">
            <Input
              type="number"
              min={1}
              max={20}
              autoFocus
              value={expected}
              onChange={(event) => setExpected(event.target.value)}
              onKeyDown={(event) => event.key === 'Enter' && engine && void identify()}
              placeholder="Detect automatically"
            />
            <div className="flex flex-wrap gap-1.5">
              {[2, 3, 4, 5, 6, 8].map((count) => (
                <button
                  key={count}
                  type="button"
                  onClick={() => setExpected(String(count))}
                  className={cn(
                    'h-8 min-w-9 rounded-lg border px-2 text-xs font-medium transition-colors',
                    expected === String(count) ? 'border-af-accent bg-af-accent text-af-on-accent' : 'border-af-border text-af-text-2 hover:bg-af-hover',
                  )}
                >
                  {count}
                </button>
              ))}
            </div>
          </div>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setIdentifyOpen(false)}>
              Cancel
            </Button>
            <Button onClick={() => void identify()} disabled={!engine}>
              {!isNemotron && expected ? `Find ${expected} speakers` : 'Detect automatically'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {folderPath && (
        <RetranscribeDialog
          key={meetingId}
          open={enhanceOpen}
          onOpenChange={setEnhanceOpen}
          meetingId={meetingId}
          meetingFolderPath={folderPath}
        />
      )}
    </header>
  );
}
