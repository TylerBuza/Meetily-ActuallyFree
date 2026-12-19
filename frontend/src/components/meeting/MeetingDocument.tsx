'use client';

/**
 * The meeting's document, beside the transcript: your notes, the action items,
 * and the AI summary, one continuous page. A second tab holds Ask AI.
 *
 * Notes and summary edits save themselves. When a summary arrives with an
 * action section, its items move into the action list (see
 * lib/action-item-sync) so nothing is shown twice.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { toast } from 'sonner';
import {
  AlertTriangle,
  ChevronDown,
  FileText,
  Languages,
  ListChecks,
  NotebookPen,
  RefreshCw,
  Settings2,
  Sparkles,
  Square,
  Wand2,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/surface';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { VisuallyHidden } from '@/components/ui/visually-hidden';
import { NotesEditor, type NotesContent } from '@/components/editor/NotesEditor';
import { ActionItemsList } from '@/components/actions/ActionItemsList';
import { ChatThread } from '@/components/chat/ChatThread';
import { LanguagePickerPopover } from '@/components/LanguagePickerPopover';
import { ModelSettingsModal, type ModelConfig } from '@/components/ModelSettingsModal';
import { useAutosave, saveStateLabel, type SaveState } from '@/hooks/useAutosave';
import { useMeetingNotes } from '@/hooks/meeting-details/useMeetingNotes';
import {
  askMeeting,
  listActionItems,
  onWorkspaceChange,
  type ActionItem,
} from '@/lib/workspace-api';
import { readCommittedExtraction, syncMeetingActionItems, type TranscriptLine } from '@/lib/action-item-sync';
import { completeSummaryMarkdown } from '@/lib/summary-markdown';
import type { SummarySnapshot, SummaryStatus } from '@/lib/summary-watch';
import { labelForCode } from '@/lib/summary-languages';
import type { TemplateInfo } from '@/lib/summary-templates';
import { readMeetingSummaryLanguage, saveMeetingSummaryLanguage } from '@/lib/summary-language-preferences';

export interface MeetingDocumentProps {
  meetingId: string;
  aiSummary: any;
  actionSource: SummarySnapshot | null;
  summaryUserEdited: boolean;
  onSummaryEdited: () => void;
  statusUnavailable: boolean;
  onRetryStatus: () => void;
  onSummaryChange: (summary: any, source: 'user' | 'system') => void;
  summaryStatus: SummaryStatus;
  summaryError: string | null;
  statusMessage: (status: SummaryStatus) => string;
  onGenerate: () => void;
  onRegenerate: (instructions: string) => Promise<void>;
  onStop: () => void;
  hasTranscript: boolean;
  transcript: TranscriptLine[];
  onSeek: (seconds: number) => void;
  modelConfig: ModelConfig;
  setModelConfig: (config: ModelConfig | ((prev: ModelConfig) => ModelConfig)) => void;
  onSaveModelConfig: (config?: ModelConfig) => Promise<void>;
  templates: TemplateInfo[];
  selectedTemplate: string;
  onTemplateSelect: (id: string, name: string) => void;
  onRetryTemplates?: () => void;
  onManageTemplates: (opener: HTMLButtonElement) => void;
  /** Prefill for the regenerate dialog, e.g. after a speaker rename. */
  regenerateRequest: { open: boolean; context: string; reason?: string } | null;
  onRegenerateRequestHandled: () => void;
}

const SUGGESTIONS = ['Focus on decisions and owners', 'Keep it to five bullets', 'Highlight open questions', 'Use a more formal tone'];

function SectionTitle({ icon: Icon, children, aside }: { icon: typeof FileText; children: React.ReactNode; aside?: React.ReactNode }) {
  return (
    <div className="mb-2 flex items-center justify-between gap-3">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-af-text">
        <Icon className="h-4 w-4 text-af-accent" />
        {children}
      </h2>
      {aside}
    </div>
  );
}

function SaveIndicator({ state }: { state: SaveState }) {
  const label = saveStateLabel(state);
  if (!label) return null;
  return <span className={cn('text-[11px]', state === 'error' ? 'text-af-danger' : 'text-af-text-4')}>{label}</span>;
}

function YourNotes({ meetingId, visible }: { meetingId: string; visible: boolean }) {
  const notes = useMeetingNotes(meetingId, visible);
  if (notes.state === 'deleted') return null;
  return (
    <section>
      <SectionTitle
        icon={NotebookPen}
        aside={notes.state === 'error' ? (
          <span role="alert" className="flex items-center gap-2 text-xs text-af-danger">
            Not saved
            <Button size="xs" variant="secondary" onClick={notes.retrySave}>Retry save</Button>
          </span>
        ) : <SaveIndicator state={notes.state} />}
      >
        Your notes
      </SectionTitle>
      {notes.initial === 'loading' ? (
        <Skeleton className="h-16 w-full" />
      ) : notes.initial === 'error' ? (
        <div role="alert" className="flex items-center gap-3 text-xs text-af-text-2">
          Could not load your notes.
          <Button size="xs" variant="secondary" onClick={notes.retryLoad}>Retry</Button>
        </div>
      ) : (
        <NotesEditor
          initialBlocks={notes.initial.json}
          initialMarkdown={notes.initial.markdown}
          placeholder="Write your own notes. They stay yours: summaries never overwrite them."
          onLoadError={notes.loadFailed}
          onDraft={notes.schedule}
        />
      )}
    </section>
  );
}

export function MeetingDocument(props: MeetingDocumentProps) {
  const [tab, setTab] = useState<'notes' | 'ask'>('notes');
  return (
    <Tabs value={tab} onValueChange={(value) => setTab(value as 'notes' | 'ask')} className="flex h-full min-h-0 flex-col">
      <div className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-af-border px-4">
        <TabsList className="h-8" aria-label="Meeting tools">
          <TabsTrigger value="notes" className="text-xs">
            <NotebookPen className="!size-3.5" />
            Notes
          </TabsTrigger>
          <TabsTrigger value="ask" className="text-xs">
            <Sparkles className="!size-3.5" />
            Ask AI
          </TabsTrigger>
        </TabsList>
      </div>
      <TabsContent value="notes" className="mt-0 min-h-0 flex-1 data-[state=active]:flex data-[state=inactive]:hidden" forceMount>
        <NotesTab {...props} visible={tab === 'notes'} />
      </TabsContent>
      <TabsContent value="ask" className="mt-0 min-h-0 flex-1 data-[state=inactive]:hidden" forceMount>
        <ChatThread
          historyKey={`meeting:${props.meetingId}`}
          ask={(question, history) => askMeeting(props.meetingId, question, history)}
          suggestions={['What was decided?', 'Who owns what?', 'What questions are still open?', 'Summarize the last ten minutes']}
          placeholder="Ask about this meeting…"
          emptyTitle="Ask about this meeting"
          emptyHint="Answers use the whole transcript, your notes, the summary, and the action items, with links to the moment."
          footnote="Uses your configured AI model. Cloud providers receive the parts of this meeting needed to answer."
          onSeek={props.onSeek}
        />
      </TabsContent>
    </Tabs>
  );
}

function NotesTab({
  meetingId,
  visible,
  aiSummary,
  actionSource,
  summaryUserEdited: userEdited,
  onSummaryEdited,
  statusUnavailable,
  onRetryStatus,
  onSummaryChange,
  summaryStatus,
  summaryError,
  statusMessage,
  onGenerate,
  onRegenerate,
  onStop,
  hasTranscript,
  transcript,
  onSeek,
  modelConfig,
  setModelConfig,
  onSaveModelConfig,
  templates,
  selectedTemplate,
  onTemplateSelect,
  onRetryTemplates,
  onManageTemplates,
  regenerateRequest,
  onRegenerateRequestHandled,
}: MeetingDocumentProps & { visible: boolean }) {
  // ---- Action items --------------------------------------------------------
  const [items, setItems] = useState<ActionItem[]>([]);
  const [itemsLoaded, setItemsLoaded] = useState(false);
  const itemsRead = useRef(0);
  const loadItems = useCallback(async () => {
    const request = ++itemsRead.current;
    try {
      const rows = await listActionItems({ meetingId });
      if (request === itemsRead.current) setItems(rows);
    } catch (error) {
      console.error('Failed to load action items', error);
    } finally {
      if (request === itemsRead.current) setItemsLoaded(true);
    }
  }, [meetingId]);
  useEffect(() => {
    setItemsLoaded(false);
    void loadItems();
    const unsubscribe = onWorkspaceChange(['actions'], (detail) => {
      if (detail.source === 'list') return;
      if (!detail.meetingId || detail.meetingId === meetingId) void loadItems();
    });
    return () => {
      ++itemsRead.current;
      unsubscribe();
    };
  }, [meetingId, loadItems]);

  // ---- Summary -------------------------------------------------------------
  const markdown = useMemo(() => completeSummaryMarkdown(aiSummary), [aiSummary]);
  const blocks: unknown[] | null = Array.isArray(aiSummary?.summary_json) ? aiSummary.summary_json : null;
  const [revision, setRevision] = useState(0);
  const lastEditorMarkdown = useRef<string | null>(null);

  // Remount the editor only for content it did not produce itself.
  useEffect(() => {
    if (lastEditorMarkdown.current !== null && lastEditorMarkdown.current === markdown) return;
    lastEditorMarkdown.current = null;
    setRevision((value) => value + 1);
  }, [markdown]);

  // Move a fresh summary's action section into the action list.
  const transcriptRef = useRef(transcript);
  transcriptRef.current = transcript;
  const source = summaryStatus === 'completed' && !userEdited && actionSource?.actionVersion &&
    actionSource.meeting_id === meetingId && actionSource.data === aiSummary ? actionSource : null;
  const view = useRef({ source, onSummaryChange });
  view.current = { source, onSummaryChange };
  useEffect(() => {
    if (!source) return;
    lastEditorMarkdown.current = null;
    let done = false;
    const current = () => !done && view.current.source === source && lastEditorMarkdown.current === null;
    const settle = (summary: unknown) => {
      if (!current()) return;
      // A mismatched read retires this source too: a delayed announcement
      // from the superseded extraction must not revive it.
      done = true;
      if (summary) view.current.onSummaryChange(summary, 'system');
    };
    const unsubscribe = onWorkspaceChange(['actions'], (detail) => {
      if (detail.meetingId === meetingId && detail.actionVersion === source.actionVersion && detail.summary) {
        settle(detail.summary);
      }
    });
    void syncMeetingActionItems(meetingId, source, transcriptRef.current)
      .then(async (result) => {
        // Backfill may have committed between the snapshot and subscription.
        // Reconcile once in this view, without another write or workspace event.
        if (result?.committed === false && result.summary && current()) {
          settle(await readCommittedExtraction(source, result.summary));
        }
      })
      .catch((error) => console.error('Action item sync failed', error));
    return () => {
      done = true;
      unsubscribe();
    };
  }, [source, meetingId]);

  const summarySaver = useAutosave<NotesContent>(async (content) => {
    await invoke('api_save_meeting_summary', {
      meetingId,
      summary: { markdown: content.markdown, summary_json: content.json },
      userEdit: true,
    });
  });

  const generating = summaryStatus === 'processing' || summaryStatus === 'summarizing' || summaryStatus === 'regenerating';
  const hasSummary = !!aiSummary && !!markdown.trim();

  // ---- Summary options (model, template, language) -------------------------
  const optionsButton = useRef<HTMLButtonElement>(null);
  const [language, setLanguage] = useState<string | null>(null);
  const [languageOpen, setLanguageOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void readMeetingSummaryLanguage(meetingId)
      .then((stored) => !cancelled && setLanguage(stored.language))
      .catch(() => !cancelled && setLanguage(null));
    return () => {
      cancelled = true;
    };
  }, [meetingId]);
  const changeLanguage = async (code: string | null) => {
    const previous = language;
    setLanguage(code);
    setLanguageOpen(false);
    try {
      const saved = await saveMeetingSummaryLanguage(meetingId, code);
      setLanguage(saved.language);
    } catch (error) {
      setLanguage(previous);
      toast.error('Could not save the summary language');
    }
  };
  const template = templates.find(t => t.id === selectedTemplate);
  const templateName = template ? `${template.name}${template.isDefault ? ' (default)' : ''}` : 'Saved default';
  const modelLabel = modelConfig?.model ? modelConfig.model : 'No model';
  const languageLabel = language ? labelForCode(language) : 'Auto language';

  // ---- Regenerate ------------------------------------------------------------
  const [regenerateOpen, setRegenerateOpen] = useState(false);
  const [instructions, setInstructions] = useState('');
  const [regenerating, setRegenerating] = useState(false);
  const [regenerateReason, setRegenerateReason] = useState<string | undefined>();
  const editedSummarySaved = summarySaver.state === 'idle' || summarySaver.state === 'saved';
  useEffect(() => {
    if (!regenerateRequest?.open) return;
    setInstructions(regenerateRequest.context);
    setRegenerateReason(regenerateRequest.reason);
    setRegenerateOpen(true);
    onRegenerateRequestHandled();
  }, [regenerateRequest, onRegenerateRequestHandled]);

  const submitRegenerate = async () => {
    if (!editedSummarySaved || regenerating || generating || summaryStatus === 'checking') return;
    setRegenerating(true);
    try {
      setRegenerateOpen(false);
      await onRegenerate(instructions.trim());
    } finally {
      setRegenerating(false);
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-3xl space-y-6 pb-16 pl-10 pr-5 pt-4 pane-md:pt-5">
        <YourNotes key={meetingId} meetingId={meetingId} visible={visible} />

        {/* Action items */}
        <section>
          <SectionTitle
            icon={ListChecks}
            aside={
              items.length > 0 ? (
                <span className="text-[11px] tabular-nums text-af-text-4">
                  {items.filter((item) => item.done).length} of {items.length} done
                </span>
              ) : undefined
            }
          >
            Action items
          </SectionTitle>
          {itemsLoaded ? (
            <ActionItemsList
              items={items}
              onItemsChange={(next) => {
                ++itemsRead.current;
                setItems(next);
              }}
              meetingId={meetingId}
              onSeek={onSeek}
              emptyText={hasSummary ? 'No action items were found.' : 'Items from the summary appear here. You can add your own any time.'}
            />
          ) : (
            <div className="space-y-2">
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-4/5" />
            </div>
          )}
        </section>

        {/* Summary */}
        <section>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-af-text">
                <Sparkles className="h-4 w-4 text-af-accent" />
                AI summary
                {userEdited && hasSummary && (
                  <span className="rounded-full bg-af-panel-2 px-1.5 py-0.5 text-[10px] font-medium text-af-text-3">Edited</span>
                )}
              </h2>
              <p className="mt-0.5 truncate text-[11px] text-af-text-4" title={`Template for the next summary: ${templateName}`}>
                {modelLabel} · {templateName} · {languageLabel}
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              <SaveIndicator state={summarySaver.state} />
              <Popover>
                <PopoverTrigger asChild>
                  <Button ref={optionsButton} variant="ghost" size="sm" className="h-7 px-2 text-xs">
                    <Settings2 />
                    Options
                    <ChevronDown className="!size-3" />
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="end" className="w-80 space-y-3 p-3.5">
                  <p className="text-xs font-semibold text-af-text">Summary options</p>
                  <div className="space-y-1">
                    <span className="text-[11px] text-af-text-3">Model</span>
                    <div className="flex items-center justify-between gap-2 rounded-lg border border-af-border bg-af-panel-2 px-3 py-2">
                      <span className="min-w-0 truncate text-xs text-af-text">
                        {modelConfig?.provider ? `${modelConfig.provider} · ` : ''}
                        {modelLabel}
                      </span>
                      <Button variant="ghost" size="xs" onClick={() => setModelOpen(true)}>
                        Change
                      </Button>
                    </div>
                  </div>
                  <div className="space-y-1">
                    <span className="text-[11px] text-af-text-3">Template</span>
                    <Select
                      value={selectedTemplate}
                      disabled={!templates.length || !!onRetryTemplates}
                      onValueChange={(id) => onTemplateSelect(id, templates.find((t) => t.id === id)?.name ?? id)}
                    >
                      <SelectTrigger className="h-8 text-xs" aria-label="Template for this meeting">
                        <SelectValue placeholder="Saved default" />
                      </SelectTrigger>
                      <SelectContent className="max-w-[min(22rem,calc(100vw-2rem))]">
                        {templates.map((item) => (
                          <SelectItem key={item.id} value={item.id} className="[overflow-wrap:anywhere]">
                            {item.name}{item.isDefault && ' (default)'}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {onRetryTemplates && (
                      <p role="alert" className="text-xs text-af-danger">
                        Could not load templates. <button type="button" className="underline" onClick={onRetryTemplates}>Retry</button>
                      </p>
                    )}
                    {/* The popover unmounts when the manager opens. Return focus to its persistent trigger. */}
                    <button
                      type="button"
                      onClick={() => { if (optionsButton.current) onManageTemplates(optionsButton.current); }}
                      className="text-[11px] text-af-accent hover:underline"
                    >
                      Create or edit templates…
                    </button>
                  </div>
                  <div className="space-y-1">
                    <span className="text-[11px] text-af-text-3">Language</span>
                    <Popover open={languageOpen} onOpenChange={setLanguageOpen}>
                      <PopoverTrigger asChild>
                        <button
                          type="button"
                          className="flex h-8 w-full items-center justify-between rounded-lg border border-af-border-strong bg-af-panel-2 px-3 text-xs text-af-text transition-colors hover:border-af-text-4/70"
                        >
                          <span className="flex items-center gap-2">
                            <Languages className="h-3.5 w-3.5 text-af-text-3" />
                            {language ? labelForCode(language) : 'Auto (match the transcript)'}
                          </span>
                          <ChevronDown className="h-3.5 w-3.5 text-af-text-3" />
                        </button>
                      </PopoverTrigger>
                      <PopoverContent align="start" className="w-auto border-0 bg-transparent p-0 shadow-none">
                        <LanguagePickerPopover
                          value={language}
                          onChange={(code) => void changeLanguage(code)}
                          onClose={() => setLanguageOpen(false)}
                          autoSubtitle="Uses the transcript's main language"
                        />
                      </PopoverContent>
                    </Popover>
                  </div>
                </PopoverContent>
              </Popover>
              {generating ? (
                <Button variant="soft" size="sm" className="h-7 text-xs" onClick={onStop}>
                  <Square className="!size-3" fill="currentColor" />
                  Stop
                </Button>
              ) : hasSummary && summaryStatus !== 'checking' ? (
                <Button variant="secondary" size="sm" className="h-7 text-xs" onClick={() => setRegenerateOpen(true)} disabled={!hasTranscript || !editedSummarySaved}>
                  <RefreshCw />
                  Regenerate
                </Button>
              ) : null}
            </div>
          </div>

          {statusUnavailable && (
            <div role="alert" className="mb-3 flex items-center gap-3 text-xs text-af-text-2">
              Could not check summary status.
              <Button size="xs" variant="secondary" onClick={onRetryStatus}>Check again</Button>
            </div>
          )}
          {summaryError && !generating && summaryStatus !== 'checking' && (
            <div role="alert" className="mb-3 flex items-start gap-3 rounded-xl border border-af-danger/30 bg-af-danger/[0.07] px-3.5 py-3">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-af-danger" />
              <div className="min-w-0 flex-1">
                <p className="text-[13px] font-medium text-af-text">The summary could not be generated</p>
                <p className="mt-0.5 break-words text-xs text-af-text-2">{summaryError}</p>
              </div>
              <Button size="xs" variant="secondary" disabled={!editedSummarySaved} onClick={() => (hasSummary ? setRegenerateOpen(true) : onGenerate())}>
                Try again
              </Button>
            </div>
          )}

          {summaryStatus === 'checking' ? (
            !statusUnavailable && <Skeleton className="h-16 w-full" />
          ) : generating ? (
            <div className="space-y-3 rounded-xl border border-af-border p-4">
              <p className="flex items-center gap-2 text-xs text-af-text-2">
                <Wand2 className="h-3.5 w-3.5 animate-af-breathe text-af-accent" />
                {statusMessage(summaryStatus) || 'Writing the summary…'}
              </p>
              <Skeleton className="h-3.5 w-11/12" />
              <Skeleton className="h-3.5 w-4/5" />
              <Skeleton className="h-3.5 w-3/5" />
            </div>
          ) : hasSummary ? (
            <NotesEditor
              key={`summary-${meetingId}-${revision}`}
              initialBlocks={blocks}
              initialMarkdown={blocks ? null : markdown}
              placeholder="The summary is empty."
              onChange={(content) => {
                lastEditorMarkdown.current = completeSummaryMarkdown({ markdown: content.markdown });
                onSummaryEdited();
                onSummaryChange({ markdown: content.markdown, summary_json: content.json }, 'user');
                summarySaver.schedule(content);
              }}
            />
          ) : (
            <div className="rounded-xl border border-dashed border-af-border-strong px-5 py-7 text-center">
              <span className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-xl bg-af-accent/[0.12] text-af-accent">
                <Sparkles className="h-4 w-4" />
              </span>
              <p className="text-sm font-medium text-af-text">{hasTranscript ? 'No summary yet' : 'Nothing to summarize yet'}</p>
              <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-af-text-3 [overflow-wrap:anywhere]">
                {hasTranscript
                  ? `Uses ${modelLabel} with the ${templateName} template. Action items it finds are added to the list above.`
                  : 'A summary can be written once the meeting has a transcript.'}
              </p>
              {hasTranscript && (
                <Button className="mt-4" onClick={onGenerate}>
                  <Sparkles />
                  Generate summary
                </Button>
              )}
            </div>
          )}
        </section>
      </div>

      <Dialog open={regenerateOpen} onOpenChange={(open) => !regenerating && setRegenerateOpen(open)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <RefreshCw className="h-4 w-4 text-af-accent" />
              Regenerate the summary
            </DialogTitle>
            <DialogDescription>
              {regenerateReason ?? 'Add one-off instructions for this run if you like. Your saved settings stay the same.'}
            </DialogDescription>
          </DialogHeader>
          {userEdited && (
            <div className="flex items-start gap-2.5 rounded-xl border border-af-warning/30 bg-af-warning/[0.08] px-3.5 py-3 text-xs text-af-text-2">
              <AlertTriangle className="mt-px h-4 w-4 shrink-0 text-af-warning" />
              <span>
                You edited this summary. Regenerating replaces those edits. <strong className="text-af-text">Your notes and action items are kept.</strong>
              </span>
            </div>
          )}
          <Textarea
            value={instructions}
            onChange={(event) => setInstructions(event.target.value)}
            rows={3}
            placeholder="e.g. Focus on decisions and next steps"
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') void submitRegenerate();
            }}
          />
          <div className="flex flex-wrap gap-1.5">
            {SUGGESTIONS.map((suggestion) => (
              <button
                key={suggestion}
                type="button"
                onClick={() => setInstructions((current) => (current.trim() ? `${current.trim()}\n${suggestion}` : suggestion))}
                className="rounded-full border border-af-border px-2.5 py-1 text-[11px] text-af-text-2 transition-colors hover:border-af-accent/40 hover:text-af-text"
              >
                + {suggestion}
              </button>
            ))}
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setRegenerateOpen(false)} disabled={regenerating}>
              Cancel
            </Button>
            <Button onClick={() => void submitRegenerate()} loading={regenerating} disabled={!editedSummarySaved || generating || summaryStatus === 'checking'}>
              {userEdited ? 'Replace and regenerate' : 'Regenerate'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={modelOpen} onOpenChange={setModelOpen}>
        <DialogContent className="max-w-2xl" aria-describedby={undefined}>
          <VisuallyHidden>
            <DialogTitle>Summary model</DialogTitle>
          </VisuallyHidden>
          <ModelSettingsModal
            onSave={async (config) => {
              await onSaveModelConfig(config);
              setModelOpen(false);
            }}
            modelConfig={modelConfig}
            setModelConfig={setModelConfig}
            skipInitialFetch
            layout="dialog"
          />
        </DialogContent>
      </Dialog>
    </div>
  );
}
