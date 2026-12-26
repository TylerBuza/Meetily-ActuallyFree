import React, { useState, useEffect, useRef, useMemo } from 'react';
import { Spinner } from '@/components/ui/spinner';
import { RefreshCw, Globe, AlertCircle, Cpu, BookOpen } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Button } from '../ui/button';
import { Textarea } from '../ui/textarea';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { invoke } from '@tauri-apps/api/core';
import { toast } from 'sonner';
import { useConfig } from '@/contexts/ConfigContext';
import { useRouter } from 'next/navigation';
import { LANGUAGES } from '@/constants/languages';
import { tNow, useI18n, type MessageKey, type TranslateValues } from '@/i18n';
import { useTranscriptionModels, ModelOption } from '@/hooks/useTranscriptionModels';
import { usePostCallJobs } from '@/contexts/PostCallJobsContext';

interface RetranscribeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  meetingId: string;
  meetingFolderPath: string | null;
}

interface VocabularyConfig {
  global: string;
  meeting: string;
}

interface PostCallTranscriptConfig {
  provider: 'live' | 'whisper' | 'parakeet' | 'cohere-local';
  model: string;
}

export function RetranscribeDialog({
  open,
  onOpenChange,
  meetingId,
  meetingFolderPath,
}: RetranscribeDialogProps) {
  const { t } = useI18n();
  const router = useRouter();
  const jobs = usePostCallJobs();
  const submitting = useRef(false);
  const { selectedLanguage, transcriptModelConfig } = useConfig();
  const [isProcessing, setIsProcessing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedLang, setSelectedLang] = useState(selectedLanguage || 'auto');
  const [vocabularyTerms, setVocabularyTerms] = useState('');
  const [vocabularyScope, setVocabularyScope] = useState<'meeting' | 'global'>('meeting');
  const [savedMeetingVocabulary, setSavedMeetingVocabulary] = useState('');
  const [isClearingMeetingVocabulary, setIsClearingMeetingVocabulary] = useState(false);

  // Use centralized model fetching hook
  const {
    availableModels,
    selectedModelKey,
    setSelectedModelKey,
    loadingModels,
    hasWhisperModel,
    hasParakeetModel,
    hasCohereModel,
    fetchModels,
    resetSelection,
  } = useTranscriptionModels(transcriptModelConfig);

  const openWhisperSettings = () => {
    sessionStorage.setItem('meetily-settings-tab', 'Transcriptionmodels');
    sessionStorage.setItem('meetily-settings-transcription-section', 'post-call');
    onOpenChange(false);
    router.push('/settings');
  };

  // Track previous open state to only reset on closed→open transition
  const prevOpenRef = useRef(false);

  // Helper to get selected model details (memoized)
  const selectedModelDetails = useMemo((): ModelOption | undefined => {
    if (!selectedModelKey) return undefined;
    const colonIndex = selectedModelKey.indexOf(':');
    if (colonIndex === -1) return undefined;
    const provider = selectedModelKey.slice(0, colonIndex);
    const name = selectedModelKey.slice(colonIndex + 1);
    return availableModels.find(m => m.provider === provider && m.name === name);
  }, [selectedModelKey, availableModels]);
  const isParakeetModel = selectedModelDetails?.provider === 'parakeet';
  const isCohereModel = selectedModelDetails?.provider === 'cohere-local';
  const cohereLanguages = new Set(['en', 'zh', 'de', 'es', 'ko', 'fr', 'ja', 'pt', 'pl', 'nl', 'ar', 'it', 'vi', 'el']);
  const languageOptions = isCohereModel
    ? LANGUAGES.filter((lang) => lang.code === 'auto' || cohereLanguages.has(lang.code))
    : LANGUAGES;

  useEffect(() => {
    if (isParakeetModel && selectedLang !== 'auto') {
      setSelectedLang('auto');
    }
    if (isCohereModel && selectedLang !== 'auto' && !cohereLanguages.has(selectedLang)) {
      setSelectedLang('auto');
    }
  }, [isParakeetModel, isCohereModel, selectedLang]);

  // Reset state only when dialog transitions from closed to open
  // This prevents re-initialization when config changes while dialog is already open
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;

    if (open && !wasOpen) {
      resetSelection();
      setIsProcessing(submitting.current);
      setError(null);
      setSelectedLang(selectedLanguage || 'auto');
      setVocabularyTerms('');
      setVocabularyScope('meeting');
      setSavedMeetingVocabulary('');

      // A post-call default is independent from the live model. Existing users
      // stay on the live model until they explicitly choose a post-call model.
      void invoke<PostCallTranscriptConfig>('api_get_post_call_transcript_config')
        .then((config) => fetchModels(config.provider === 'live'
          ? transcriptModelConfig
          : { provider: config.provider, model: config.model }))
        .catch((loadError) => {
          console.error('Failed to load post-call transcription config:', loadError);
          return fetchModels();
        });
      invoke<VocabularyConfig>('api_get_vocabulary', { meetingId })
        .then((config) => setSavedMeetingVocabulary(config.meeting || ''))
        .catch((loadError) => console.error('Failed to load meeting vocabulary:', loadError));
    }
  }, [open, selectedLanguage, transcriptModelConfig, fetchModels, meetingId]);

  const handleStartRetranscription = async () => {
    if (!jobs || submitting.current) return;
    if (!meetingFolderPath) {
      setError(t('meeting.meetingFolderPathUnavailable'));
      return;
    }

    submitting.current = true;
    setIsProcessing(true);
    setError(null);

    try {
      const languageToSend = isParakeetModel ? null : selectedLang === 'auto' ? null : selectedLang;
      await jobs.enqueue(meetingId, {
        meetingFolderPath,
        language: languageToSend,
        model: selectedModelDetails?.name || null,
        provider: selectedModelDetails?.provider || null,
        vocabularyTerms: isCohereModel ? null : vocabularyTerms.trim() || null,
        vocabularyScope,
      });
      onOpenChange(false);
      toast.info('Added to the transcription queue', {
        description: 'Pause, resume or cancel from the sidebar.',
      });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      if (!prevOpenRef.current) toast.error('Could not queue retranscription', { description: message });
    } finally {
      submitting.current = false;
      setIsProcessing(false);
    }
  };

  const clearMeetingVocabulary = async () => {
    setIsClearingMeetingVocabulary(true);
    try {
      await invoke<string>('api_save_meeting_vocabulary', {
        meetingId,
        vocabulary: '',
      });
      setSavedMeetingVocabulary('');
      toast.success(tNow('meeting.meetingVocabularyCleared'));
    } catch (clearError) {
      toast.error(typeof clearError === 'string' ? clearError : String(clearError));
    } finally {
      setIsClearingMeetingVocabulary(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-[500px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {isProcessing ? (
              <>
                <Spinner className="h-5 w-5 text-af-accent" />
                Adding to queue…
              </>
            ) : error ? (
              <>
                <AlertCircle className="h-5 w-5 text-af-danger" />
                Could not queue this meeting
              </>
            ) : (
              <>
                <RefreshCw className="h-5 w-5 text-af-accent" />
                {t('meeting.retranscribeMeetingTitle')}
              </>
            )}
          </DialogTitle>
          <DialogDescription>
            {isProcessing
              ? 'You can close this dialog.'
              : error
                ? 'Review the error below and try again.'
                : 'A successful run replaces the current transcript. New recordings pause the queue automatically. Quitting clears unfinished work.'}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-4">
          {!isProcessing && !error && (
            !isParakeetModel ? (
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <Globe className="h-4 w-4 text-muted-foreground" />
                  <span className="text-sm font-medium">{t('meeting.languageLabel')}</span>
                </div>
                <Select value={selectedLang} onValueChange={setSelectedLang}>
                  <SelectTrigger className="w-full" aria-label={t('meeting.languageLabel')}>
                    <SelectValue placeholder={t('meeting.selectLanguage')} />
                  </SelectTrigger>
                  <SelectContent className="max-h-60">
                    {languageOptions.map((lang) => (
                      <SelectItem key={lang.code} value={lang.code}>
                        {t(lang.labelKey)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  {t('meeting.languageAccuracyHint')}
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <Globe className="h-4 w-4 text-muted-foreground" />
                  <span className="text-sm font-medium">{t('meeting.languageLabel')}</span>
                </div>
                <p className="text-xs text-muted-foreground">
                  {t('meeting.parakeetLanguageUnsupported')}
                </p>
              </div>
            )
          )}

          {!isProcessing && !error && (
            <div className="space-y-3">
              <div className="flex items-center gap-2">
                <Cpu className="h-4 w-4 text-muted-foreground" />
                <span className="text-sm font-medium">{t('meeting.modelLabel')}</span>
              </div>
              <Select
                value={selectedModelKey}
                onValueChange={(value) => {
                  if (value === 'install:whisper') {
                    openWhisperSettings();
                    return;
                  }
                  setSelectedModelKey(value);
                }}
                disabled={loadingModels}
              >
                <SelectTrigger className="w-full" aria-label={t('meeting.modelLabel')}>
                  <SelectValue placeholder={loadingModels ? t('meeting.loadingModels') : t('meeting.selectModel')} />
                </SelectTrigger>
                <SelectContent>
                  {availableModels.map((model) => (
                    <SelectItem key={`${model.provider}:${model.name}`} value={`${model.provider}:${model.name}`}>
                      {model.displayName} ({Math.round(model.size_mb)} MB)
                    </SelectItem>
                  ))}
                  {!hasWhisperModel && (
                    <SelectItem value="install:whisper">
                      {t('meeting.installWhisperModel')}
                    </SelectItem>
                  )}
                </SelectContent>
              </Select>
              {!loadingModels && (
                <div className="grid gap-2 text-xs sm:grid-cols-2">
                  <div className="rounded-md border border-border bg-muted/30 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium">Parakeet</span>
                      <span className={hasParakeetModel ? 'text-af-success' : 'text-muted-foreground'}>
                        {hasParakeetModel ? t('meeting.installed') : t('meeting.notInstalled')}
                      </span>
                    </div>
                    <p className="mt-1 text-muted-foreground">
                      {t('meeting.parakeetDescription')}
                    </p>
                  </div>
                  <div className="rounded-md border border-border bg-muted/30 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium">Whisper</span>
                      <span className={hasWhisperModel ? 'text-af-success' : 'text-af-warning'}>
                        {hasWhisperModel ? t('meeting.installed') : t('meeting.optional')}
                      </span>
                    </div>
                    <p className="mt-1 text-muted-foreground">
                      {t('meeting.whisperDescription')}
                    </p>
                    {!hasWhisperModel && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="mt-2 h-7 w-full text-xs"
                        onClick={openWhisperSettings}
                      >
                        {t('meeting.installWhisper')}
                      </Button>
                    )}
                  </div>
                  <div className="rounded-md border border-border bg-muted/30 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium">Cohere Transcribe 2</span>
                      <span className={hasCohereModel ? 'text-af-success' : 'text-muted-foreground'}>
                        {hasCohereModel ? 'Installed' : 'Local only'}
                      </span>
                    </div>
                    <p className="mt-1 text-muted-foreground">
                      Local Post-Call/Retranscription only. No live capture or cloud transcription.
                    </p>
                    {!hasCohereModel && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="mt-2 h-7 w-full text-xs"
                        onClick={openWhisperSettings}
                      >
                        Install Cohere
                      </Button>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {!isProcessing && !error && !isCohereModel && (
            <div className="space-y-3 rounded-lg border border-border p-3">
              <div className="flex items-center gap-2">
                <BookOpen className="h-4 w-4 text-muted-foreground" />
                <span className="text-sm font-medium">{t('meeting.addVocabularyHints')}</span>
              </div>
              <Textarea
                aria-label={t('meeting.addVocabularyHints')}
                value={vocabularyTerms}
                onChange={(event) => setVocabularyTerms(event.target.value)}
                maxLength={1000}
                rows={3}
                placeholder={t('meeting.vocabularyPlaceholder')}
              />
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>{t('meeting.vocabularySavedNote')}</span>
                <span>{vocabularyTerms.length}/1000</span>
              </div>
              {vocabularyTerms.trim() && (
                <div className="space-y-2">
                  <span className="text-xs font-medium">{t('meeting.useTermsFor')}</span>
                  <Select
                    value={vocabularyScope}
                    onValueChange={(value) => setVocabularyScope(value as 'meeting' | 'global')}
                  >
                    <SelectTrigger className="w-full" aria-label={t('meeting.useTermsFor')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="meeting">{t('meeting.thisMeetingOnly')}</SelectItem>
                      <SelectItem value="global">{t('meeting.thisAndFutureMeetings')}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              )}
              {savedMeetingVocabulary && (
                <div className="rounded-md bg-muted/60 px-3 py-2">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs font-medium">{t('meeting.alreadySavedForMeeting')}</p>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2 text-xs"
                      disabled={isClearingMeetingVocabulary}
                      onClick={clearMeetingVocabulary}
                    >
                      {isClearingMeetingVocabulary ? t('meeting.clearing') : t('meeting.clear')}
                    </Button>
                  </div>
                  <p className="mt-1 max-h-16 overflow-y-auto whitespace-pre-wrap break-words text-xs text-muted-foreground">
                    {savedMeetingVocabulary}
                  </p>
                </div>
              )}
            </div>
          )}

          {error && (
            <div className="bg-af-danger/10 border border-af-danger/35 rounded-lg p-3">
              <p className="text-sm text-af-danger">{error}</p>
            </div>
          )}
        </div>

        <DialogFooter>
          {!isProcessing && !error && (
            <>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                {t('meeting.cancel')}
              </Button>
              <Button
                onClick={handleStartRetranscription}
                className="bg-af-accent hover:bg-af-accent-hover"
                disabled={!meetingFolderPath || !jobs || isClearingMeetingVocabulary || loadingModels || !selectedModelDetails}
              >
                <RefreshCw className="h-4 w-4 mr-2" />
                Add to queue
              </Button>
            </>
          )}
          {isProcessing && (
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              Close
            </Button>
          )}
          {error && (
            <>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                {t('meeting.close')}
              </Button>
              <Button
                onClick={() => {
                  setError(null);
                }}
                variant="outline"
              >
                {t('meeting.tryAgainUpper')}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
