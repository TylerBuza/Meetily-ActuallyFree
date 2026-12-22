import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { scrollBehavior } from '@/lib/motion';
import { Spinner } from '@/components/ui/spinner';
import { Progress } from '@/components/ui/progress';
import { invoke } from '@tauri-apps/api/core';
import { OPTIONAL_MODEL_PREFERENCES_CHANGED } from '@/lib/optional-model-activation';
import { useOptionalModelDownloads } from '@/contexts/OptionalModelDownloadsContext';
import { BookOpen, Check, CheckCircle2, ChevronDown, Clock3, Languages, Radio, Zap } from 'lucide-react';
import { toast } from 'sonner';
import { Textarea } from './ui/textarea';
import { Button } from './ui/button';
import { Label } from './ui/label';
import { Switch } from './ui/switch';
import { RecordingPreferences } from './RecordingSettings';
import { patchRecordingPreferences } from '@/lib/recording-preferences';
import { ModelManager } from './WhisperModelManager';
import { ParakeetModelManager } from './ParakeetModelManager';
import { CohereModelManager } from './CohereModelManager';
import type { RawModelInfo } from '@/hooks/useTranscriptionModels';
import { isVisibleParakeetModel } from '@/lib/parakeet';
import { useLabs } from '@/hooks/useLabs';

export interface TranscriptModelProps {
    provider: 'localWhisper' | 'parakeet' | 'deepgram' | 'elevenLabs' | 'groq' | 'openai';
    model: string;
    apiKey?: string | null;
}

export interface TranscriptSettingsProps {
    transcriptModelConfig: TranscriptModelProps;
    setTranscriptModelConfig: (config: TranscriptModelProps) => void;
    onModelSelect?: () => void;
}

interface VocabularyConfig {
    global: string;
    meeting: string;
}

interface PostCallTranscriptConfig {
    provider: 'live' | 'whisper' | 'parakeet' | 'cohere-local';
    model: string;
}

interface InstalledModel {
    provider: 'whisper' | 'parakeet' | 'cohere-local';
    name: string;
}

const DEFAULT_POST_CALL_CONFIG: PostCallTranscriptConfig = {
    provider: 'live',
    model: '',
};

interface ProviderCardProps {
    name: 'Parakeet' | 'Whisper' | 'Cohere';
    purpose: 'live' | 'post-call';
    selected: boolean;
    busy: boolean;
    onSelect?: () => void;
    badge: string;
    labsBadge?: string;
    description: string;
    children?: ReactNode;
}

// The header selects a provider. Nested model choices and progress controls
// are siblings, so their keyboard input never selects the provider as well.
function ProviderCard({ name, purpose, selected, busy, onSelect, badge, labsBadge, description, children }: ProviderCardProps) {
    const Icon = name === 'Parakeet' ? Zap : Languages;
    return (
        <div className={cn(
            'space-y-3 rounded-xl border p-4 transition-colors',
            selected ? 'border-af-accent bg-[var(--af-accent-soft)]' : 'border-af-border-strong bg-af-panel-2',
        )}>
            <div className="relative -mx-2 flex items-start gap-2.5 px-2">
                <Icon className={cn('mt-0.5 size-[18px] shrink-0', name === 'Parakeet' ? 'text-af-warning' : 'text-af-accent')} />
                <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                        <h4 className="text-[15px] font-semibold">
                            {onSelect ? (
                                <button
                                    type="button"
                                    aria-label={`Use ${name} for ${purpose} transcription`}
                                    aria-pressed={selected}
                                    aria-disabled={busy}
                                    onClick={busy ? undefined : onSelect}
                                    className="rounded after:absolute after:inset-x-0 after:-inset-y-2 after:rounded-lg hover:after:bg-af-accent/[0.05] aria-disabled:cursor-wait"
                                >
                                    {name}
                                </button>
                            ) : name}
                        </h4>
                        <span className="text-xs font-medium text-af-text-3">{badge}</span>
                        {labsBadge && <span className="text-xs font-medium text-af-accent">{labsBadge}</span>}
                        {selected ? (
                            <span className="inline-flex items-center gap-1 text-xs font-semibold text-af-accent">
                                <CheckCircle2 className="size-3.5" /> {`Selected for ${purpose}`}
                            </span>
                        ) : onSelect ? <span className="text-xs font-medium text-af-accent">Select</span> : null}
                    </div>
                    <p className="text-[13px] leading-5 text-af-text-2">{description}</p>
                </div>
            </div>
            {children}
        </div>
    );
}

export function TranscriptSettings({ transcriptModelConfig, setTranscriptModelConfig, onModelSelect }: TranscriptSettingsProps) {
    const { jobs } = useOptionalModelDownloads();
    const whisperJob = jobs.whisper;
    const isWhisperDownloading = whisperJob.status === 'downloading' || whisperJob.status === 'activating';
    const [uiProvider, setUiProvider] = useState<TranscriptModelProps['provider']>(transcriptModelConfig.provider);
    const [whisperManagerOpen, setWhisperManagerOpen] = useState(false);
    const [installedModels, setInstalledModels] = useState<InstalledModel[]>([]);
    const [isSavingLive, setIsSavingLive] = useState(false);
    const [postCallConfig, setPostCallConfig] = useState<PostCallTranscriptConfig>(DEFAULT_POST_CALL_CONFIG);
    const [isLoadingPostCall, setIsLoadingPostCall] = useState(true);
    const [isSavingPostCall, setIsSavingPostCall] = useState(false);
    const [postCallSaved, setPostCallSaved] = useState(false);
    const [postCallError, setPostCallError] = useState<string | null>(null);
    const [vocabulary, setVocabulary] = useState('');
    const [isSavingVocabulary, setIsSavingVocabulary] = useState(false);
    const [vocabularySaved, setVocabularySaved] = useState(false);
    const [vocabularyError, setVocabularyError] = useState<string | null>(null);
    const [realTimeTranscription, setRealTimeTranscription] = useState(false);
    // Labs speech options that are on are named on the engine they change.
    const { labs } = useLabs();
    const vocabularyRevisionRef = useRef(0);
    const liveSaveInFlightRef = useRef(false);
    const postCallSaveInFlightRef = useRef(false);
    const postCallRevisionRef = useRef(0);
    const postCallSectionRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        let disposed = false;
        const refreshPostCall = () => {
            if (postCallSaveInFlightRef.current) return;
            const revision = ++postCallRevisionRef.current;
            void invoke<PostCallTranscriptConfig>('api_get_post_call_transcript_config').then(config => {
                if (!disposed && revision === postCallRevisionRef.current) {
                    setPostCallConfig(config);
                    setPostCallError(null);
                }
            }).catch(error => console.error('Could not refresh activated post-call model:', error));
        };
        window.addEventListener(OPTIONAL_MODEL_PREFERENCES_CHANGED, refreshPostCall);
        return () => { disposed = true; window.removeEventListener(OPTIONAL_MODEL_PREFERENCES_CHANGED, refreshPostCall); };
    }, []);

    useEffect(() => {
        invoke<RecordingPreferences>('get_recording_preferences')
            .then((p) => setRealTimeTranscription(p.real_time_transcription ?? false))
            .catch(() => {});
    }, []);

    const handleToggleRealTime = async (checked: boolean) => {
        setRealTimeTranscription(checked);
        try {
            await patchRecordingPreferences({ real_time_transcription: checked });
            toast.success(checked ? 'Faster transcription enabled' : 'Standard transcription enabled', {
                description: checked
                    ? 'Audio chunks will be streamed ~3.5s with rapid pause detection.'
                    : 'Audio chunks will use standard pause detection.'
            });
        } catch (e) {
            console.error('Failed to update real-time transcription preference:', e);
            toast.error('Failed to update streaming preference');
        }
    };

    const refreshInstalledModels = useCallback(async () => {
        const [whisperModels, parakeetModels, cohereModels] = await Promise.all([
            invoke<RawModelInfo[]>('whisper_get_available_models').catch(() => []),
            invoke<RawModelInfo[]>('parakeet_get_available_models').catch(() => []),
            invoke<RawModelInfo[]>('cohere_get_available_models').then((models) => models ?? []).catch(() => []),
        ]);
        setInstalledModels([
            ...parakeetModels
                .filter((model) => model.status === 'Available' && isVisibleParakeetModel(model.name))
                .map((model) => ({ provider: 'parakeet' as const, name: model.name })),
            ...whisperModels
                .filter((model) => model.status === 'Available')
                .map((model) => ({ provider: 'whisper' as const, name: model.name })),
            ...cohereModels
                .filter((model) => model.status === 'Available')
                .map((model) => ({ provider: 'cohere-local' as const, name: model.name })),
        ]);
    }, []);

    useEffect(() => {
        setUiProvider(transcriptModelConfig.provider);
    }, [transcriptModelConfig.provider]);

    // Setup downloads can finish while this Settings page remains mounted.
    // Refresh installed choices as well as the preference-change subscription.
    useEffect(() => {
        if (whisperJob.status === 'ready' || whisperJob.status === 'idle' || whisperJob.status === 'activation-error') void refreshInstalledModels();
    }, [whisperJob.status, refreshInstalledModels]);

    useEffect(() => {
        const requestedSection = sessionStorage.getItem('meetily-settings-transcription-section');
        sessionStorage.removeItem('meetily-settings-transcription-section');
        sessionStorage.removeItem('meetily-settings-transcription-provider');
        if (requestedSection === 'post-call') {
            setWhisperManagerOpen(true);
            window.setTimeout(() => postCallSectionRef.current?.scrollIntoView({ behavior: scrollBehavior(), block: 'start' }), 100);
        }
    }, []);

    useEffect(() => {
        void refreshInstalledModels();
        const revision = postCallRevisionRef.current;
        invoke<PostCallTranscriptConfig>('api_get_post_call_transcript_config')
            .then((config) => { if (revision === postCallRevisionRef.current) setPostCallConfig(config || DEFAULT_POST_CALL_CONFIG); })
            .catch((error) => {
                console.error('Failed to load post-call transcription config:', error);
                setPostCallError('Could not load the post-call model preference.');
            })
            .finally(() => setIsLoadingPostCall(false));
    }, [refreshInstalledModels]);

    useEffect(() => {
        const revision = vocabularyRevisionRef.current;
        invoke<VocabularyConfig>('api_get_vocabulary', { meetingId: null })
            .then((config) => {
                if (vocabularyRevisionRef.current === revision) {
                    setVocabulary(config.global || '');
                }
            })
            .catch((error) => {
                console.error('Failed to load vocabulary:', error);
                setVocabularyError('Could not load the saved vocabulary.');
            });
    }, []);

    const saveLiveConfig = async (provider: 'localWhisper' | 'parakeet', model: string): Promise<boolean> => {
        if (liveSaveInFlightRef.current) return false;
        liveSaveInFlightRef.current = true;
        setIsSavingLive(true);
        const nextConfig: TranscriptModelProps = {
            ...transcriptModelConfig,
            provider,
            model,
            apiKey: null,
        };
        try {
            await invoke('api_save_transcript_config', {
                provider,
                model,
                apiKey: null,
            });
            setUiProvider(provider);
            setTranscriptModelConfig(nextConfig);
            onModelSelect?.();
            return true;
        } catch (error) {
            toast.error('Could not save the live transcription model', {
                description: typeof error === 'string' ? error : String(error),
            });
            return false;
        } finally {
            liveSaveInFlightRef.current = false;
            setIsSavingLive(false);
        }
    };

    const savePostCallConfig = async (nextConfig: PostCallTranscriptConfig): Promise<boolean> => {
        if (postCallSaveInFlightRef.current) return false;
        postCallSaveInFlightRef.current = true;
        const previousConfig = postCallConfig;
        const revision = ++postCallRevisionRef.current;
        setPostCallConfig(nextConfig);
        setIsSavingPostCall(true);
        setPostCallSaved(false);
        setPostCallError(null);
        try {
            await invoke('api_save_post_call_transcript_config', {
                provider: nextConfig.provider,
                model: nextConfig.model,
            });
            window.dispatchEvent(new Event(OPTIONAL_MODEL_PREFERENCES_CHANGED));
            if (postCallRevisionRef.current === revision) {
                setPostCallSaved(true);
                window.setTimeout(() => setPostCallSaved(false), 2000);
            }
            return true;
        } catch (error) {
            if (postCallRevisionRef.current === revision) {
                setPostCallConfig(previousConfig);
                setPostCallError(typeof error === 'string' ? error : String(error));
            }
            return false;
        } finally {
            postCallSaveInFlightRef.current = false;
            if (postCallRevisionRef.current === revision) {
                setIsSavingPostCall(false);
            }
        }
    };

    const handlePostCallWhisperSelect = async (modelName: string) => {
        void refreshInstalledModels();
        if (!modelName) {
            if (postCallConfig.provider === 'whisper') {
                const saved = await savePostCallConfig(DEFAULT_POST_CALL_CONFIG);
                if (!saved) return false;
            }
            if (uiProvider === 'localWhisper') {
                const parakeetFallback = installedModels.find((model) => model.provider === 'parakeet');
                if (parakeetFallback) {
                    await saveLiveConfig('parakeet', parakeetFallback.name);
                }
            }
            return true;
        }
        const saved = await savePostCallConfig({ provider: 'whisper', model: modelName });
        if (!saved) return false;
        return true;
    };

    const handleParakeetModelSelect = async (modelName: string) => {
        if (!modelName) return;
        const saved = await saveLiveConfig('parakeet', modelName);
        void refreshInstalledModels();
        return saved;
    };

    const handleCohereModelSelect = async (modelName: string) => {
        if (!modelName) {
            if (postCallConfig.provider === 'cohere-local') {
                return savePostCallConfig(DEFAULT_POST_CALL_CONFIG);
            }
            return true;
        }
        const saved = await savePostCallConfig({ provider: 'cohere-local', model: modelName });
        void refreshInstalledModels();
        return saved;
    };

    const saveVocabulary = async () => {
        setIsSavingVocabulary(true);
        setVocabularySaved(false);
        setVocabularyError(null);
        const revision = vocabularyRevisionRef.current;
        try {
            const normalized = await invoke<string>('api_save_global_vocabulary', { vocabulary });
            if (vocabularyRevisionRef.current === revision) {
                setVocabulary(normalized);
            }
            setVocabularySaved(true);
            window.setTimeout(() => setVocabularySaved(false), 2000);
        } catch (error) {
            setVocabularyError(typeof error === 'string' ? error : String(error));
        } finally {
            setIsSavingVocabulary(false);
        }
    };

    const installedWhisperModels = installedModels.filter((model) => model.provider === 'whisper');
    const installedParakeetModel = installedModels.find((model) => model.provider === 'parakeet');
    const liveWhisperModel = installedWhisperModels.find((model) => model.name === transcriptModelConfig.model)
        || (postCallConfig.provider === 'whisper'
            ? installedWhisperModels.find((model) => model.name === postCallConfig.model)
            : undefined)
        || installedWhisperModels[0];
    const effectivePostCallProvider = postCallConfig.provider === 'live'
        ? (uiProvider === 'localWhisper' ? 'whisper' : 'parakeet')
        : postCallConfig.provider;
    const effectivePostCallModel = postCallConfig.provider === 'live'
        ? transcriptModelConfig.model
        : postCallConfig.model;
    const postCallWhisperModel = installedWhisperModels.find((model) => model.name === effectivePostCallModel)
        || installedWhisperModels[0];
    const postCallCohereModel = installedModels.find((model) => model.provider === 'cohere-local' && model.name === effectivePostCallModel)
        || installedModels.find((model) => model.provider === 'cohere-local');
    const openWhisperManager = () => {
        setWhisperManagerOpen(true);
        window.setTimeout(() => postCallSectionRef.current?.scrollIntoView({ behavior: scrollBehavior(), block: 'start' }), 50);
    };

    return (
        <div className="space-y-6 pb-6">
            <section className="space-y-4 rounded-2xl border border-af-border bg-af-panel-2/40 p-5 text-af-text">
                <div className="flex items-start gap-3">
                    <Radio className="mt-0.5 h-5 w-5 shrink-0 text-af-accent" />
                    <div className="min-w-0 flex-1">
                        <h3 className="font-semibold">Live transcription</h3>
                        <p className="mt-1 text-sm text-muted-foreground">Choose the model used while recording.</p>
                    </div>
                </div>

                <ProviderCard
                    name="Parakeet"
                    purpose="live"
                    selected={uiProvider === 'parakeet'}
                    busy={isSavingLive}
                    onSelect={installedParakeetModel && (() => void saveLiveConfig('parakeet', installedParakeetModel.name))}
                    badge="Recommended for live"
                    labsBadge={labs.parakeetGpu ? 'GPU · Labs' : undefined}
                    description="Fast, low-latency transcription with vocabulary hints. Uses fewer resources during meetings."
                >
                    <ParakeetModelManager
                        selectedModel={uiProvider === 'parakeet' ? transcriptModelConfig.model : undefined}
                        onModelSelect={handleParakeetModelSelect}
                        saving={isSavingLive}
                        autoSave={false}
                    />
                </ProviderCard>

                <ProviderCard
                    name="Whisper"
                    purpose="live"
                    selected={uiProvider === 'localWhisper'}
                    busy={isSavingLive}
                    onSelect={liveWhisperModel && (() => void saveLiveConfig('localWhisper', liveWhisperModel.name))}
                    badge="Better for post-call"
                    labsBadge={labs.whisperSilenceGuard ? 'Silence guard · Labs' : undefined}
                    description="Supports more languages and manual language selection. Slower and more demanding during live meetings."
                >
                    {liveWhisperModel ? (
                        <p className="text-xs text-af-text-3 [overflow-wrap:anywhere]">
                            Model: {liveWhisperModel.name}. Manage Whisper models below.
                        </p>
                    ) : (
                        <Button type="button" variant="outline" className="w-full" onClick={openWhisperManager}>
                            Install Whisper for post-call or live use
                        </Button>
                    )}
                </ProviderCard>

                {/* Faster Transcription Toggle */}
                <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--af-border-strong)] bg-[var(--af-panel)] p-4">
                    <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 font-semibold">
                            <Zap className="h-4 w-4 text-af-warning" />
                            Faster transcription
                        </div>
                        <p className="mt-1 text-xs text-[var(--af-text-2)]">
                            Show transcript updates about every 3.5 seconds, with 350 ms pause detection.
                        </p>
                        <p className="mt-1.5 text-xs text-af-warning font-medium">
                            Speaker identification may split one voice into multiple speakers.
                        </p>
                    </div>
                    <Switch
                        aria-label="Faster transcription"
                        checked={realTimeTranscription}
                        onCheckedChange={handleToggleRealTime}
                        className="shrink-0"
                    />
                </div>
            </section>

            <section ref={postCallSectionRef} className="scroll-mt-6 space-y-4 rounded-2xl border border-af-border bg-af-panel-2/40 p-5 text-af-text">
                <div className="flex items-start gap-3">
                    <Clock3 className="mt-0.5 h-5 w-5 shrink-0 text-af-accent" />
                    <div className="min-w-0 flex-1">
                        <h3 className="font-semibold">Post-call retranscription</h3>
                        <p className="mt-1 text-sm text-muted-foreground">
                            Choose the default for automatic enhancement after recording. You can still override it for each meeting.
                        </p>
                    </div>
                </div>

                <ProviderCard
                    name="Whisper"
                    purpose="post-call"
                    selected={effectivePostCallProvider === 'whisper'}
                    busy={isLoadingPostCall || isSavingPostCall}
                    onSelect={postCallWhisperModel && (() => void savePostCallConfig({ provider: 'whisper', model: postCallWhisperModel.name }))}
                    badge="Recommended for post-call"
                    labsBadge={labs.whisperSilenceGuard ? 'Silence guard · Labs' : undefined}
                    description="Use a second pass for difficult audio, with manual language control and global vocabulary as an initial prompt. Takes longer and uses more resources."
                >
                    {isWhisperDownloading ? (
                        <div className="space-y-2 border-t border-af-border pt-3">
                            <div className="flex flex-wrap items-center justify-between gap-2 text-sm font-medium">
                                <span>{whisperJob.status === 'activating' ? 'Enabling model…' : 'Downloading Whisper…'}</span>
                                <span className="tabular-nums">{Math.round(whisperJob.progress)}%</span>
                            </div>
                            <Progress aria-label="Whisper download progress" value={whisperJob.progress} />
                        </div>
                    ) : postCallWhisperModel ? (
                        <p className="text-xs text-af-text-3 [overflow-wrap:anywhere]">
                            Model: {postCallWhisperModel.name}. Manage Whisper models below.
                        </p>
                    ) : (
                        <Button type="button" variant="outline" className="w-full" onClick={openWhisperManager}>
                            Install a Whisper model
                        </Button>
                    )}
                </ProviderCard>

                <ProviderCard
                    name="Parakeet"
                    purpose="post-call"
                    selected={effectivePostCallProvider === 'parakeet'}
                    busy={isLoadingPostCall || isSavingPostCall}
                    onSelect={installedParakeetModel && (() => void savePostCallConfig({ provider: 'parakeet', model: installedParakeetModel.name }))}
                    badge="Fast and accurate"
                    labsBadge={labs.parakeetGpu ? 'GPU · Labs' : undefined}
                    description="Finish sooner with fewer resources. Uses both global and meeting vocabulary to recognize names and terms."
                >
                    {!installedParakeetModel && <p className="text-xs text-af-text-3">Install Parakeet above</p>}
                </ProviderCard>

                <ProviderCard
                    name="Cohere"
                    purpose="post-call"
                    selected={effectivePostCallProvider === 'cohere-local'}
                    busy={isLoadingPostCall || isSavingPostCall}
                    onSelect={postCallCohereModel && (() => void handleCohereModelSelect(postCallCohereModel.name))}
                    badge="Local · Post-call only"
                    description="Higher-quality local transcription with word timestamps. No live capture, cloud API, or audio upload."
                >
                    <CohereModelManager
                        selectedModel={effectivePostCallProvider === 'cohere-local' ? effectivePostCallModel : undefined}
                        onModelSelect={(model) => void handleCohereModelSelect(model)}
                        saving={isSavingPostCall}
                    />
                </ProviderCard>

                <div role="status" className="min-h-5 text-xs [overflow-wrap:anywhere]">
                    {postCallError ? (
                        <span className="text-af-danger">{postCallError}</span>
                    ) : postCallSaved ? (
                        <span className="inline-flex items-center gap-1 text-af-success"><Check className="h-3.5 w-3.5" /> Post-call default saved</span>
                    ) : postCallConfig.provider === 'live' ? (
                        <span className="text-[var(--af-text-3)]">This currently follows your live model. Choosing either card makes post-call selection independent.</span>
                    ) : null}
                </div>

                <details
                    open={whisperManagerOpen}
                    onToggle={(event) => setWhisperManagerOpen(event.currentTarget.open)}
                    className="group rounded-lg border border-[var(--af-border-strong)] bg-[var(--af-panel-2)]"
                >
                    <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 text-sm font-medium">
                        <span>Install or manage Whisper models</span>
                        <ChevronDown className="h-4 w-4 text-muted-foreground transition-transform group-open:rotate-180" />
                    </summary>
                    <div className="min-w-0 border-t border-af-border p-4">
                        <ModelManager
                            selectedModel={effectivePostCallProvider === 'whisper' ? effectivePostCallModel : undefined}
                            onModelSelect={handlePostCallWhisperSelect}
                            saving={isSavingPostCall}
                            autoSave={false}
                        />
                    </div>
                </details>
            </section>

            <section className="space-y-3 rounded-xl border border-[var(--af-border)] bg-[var(--af-panel-2)] p-4 text-[var(--af-text)]">
                <div className="flex items-start gap-3">
                    <BookOpen className="mt-0.5 h-4 w-4 shrink-0 text-af-accent" />
                    <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                            <Label htmlFor="transcription-vocabulary" className="text-sm font-medium">Global vocabulary hints</Label>
                        </div>
                        <p className="mt-1 text-xs text-muted-foreground">
                            Help Parakeet or Whisper recognize names, companies, products, acronyms, and technical terms. Parakeet uses contextual phrase boosting; Whisper uses up to 224 prompt tokens.
                        </p>
                    </div>
                </div>
                <Textarea
                    id="transcription-vocabulary"
                    value={vocabulary}
                    onChange={(event) => {
                        vocabularyRevisionRef.current += 1;
                        setVocabulary(event.target.value);
                        setVocabularySaved(false);
                        setVocabularyError(null);
                    }}
                    maxLength={1000}
                    rows={5}
                    disabled={isSavingVocabulary}
                    placeholder={'Meetily\nTauri\nKubernetes\nOKR'}
                    className="resize-y"
                />
                <div className="flex items-center justify-between gap-3">
                    <div className="min-h-5 text-xs">
                        {vocabularyError ? (
                            <span className="text-af-danger">{vocabularyError}</span>
                        ) : vocabularySaved ? (
                            <span className="inline-flex items-center gap-1 text-af-success"><Check className="h-3.5 w-3.5" /> Saved</span>
                        ) : (
                            <span className="text-muted-foreground">{vocabulary.length}/1000 characters</span>
                        )}
                    </div>
                    <Button type="button" size="sm" onClick={saveVocabulary} disabled={isSavingVocabulary}>
                        {isSavingVocabulary && <Spinner className="mr-2 h-4 w-4 " />}
                        Save vocabulary
                    </Button>
                </div>
            </section>
        </div>
    );
}
