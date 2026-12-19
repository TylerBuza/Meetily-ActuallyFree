import { useLayoutEffect, useRef } from 'react';
import { Check, HardDrive, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { cn } from '@/lib/utils';
import type { BuiltInModelStatus } from '@/lib/builtin-ai';
import { formatFileSize, type ModelInfo } from '@/lib/whisper';
import { useI18n } from '@/i18n';

interface ModelCardProps {
  status: BuiltInModelStatus['type'];
  sizeLabel?: string;
  progress?: number;
  transferDetail?: string;
  displayName: string;
  tagline?: string;
  selected: boolean;
  saving?: boolean;
  recommended?: boolean;
  badge?: { label: string; color: string };
  children?: React.ReactNode;
  onSelect: () => void;
  onDownload: () => void;
  onCancel: () => void;
  onDelete?: () => void;
}

// Whisper and Parakeet share an IPC shape. Built-in summary models report a
// resumable partial file and measure transfers in MiB instead.
export function TranscriptionModelCard({
  model: { size_mb: size, status },
  ...props
}: Omit<ModelCardProps, 'status' | 'sizeLabel' | 'progress' | 'transferDetail'> & {
  model: Pick<ModelInfo, 'size_mb' | 'status'>;
}) {
  const transfer = typeof status === 'object' && 'Downloading' in status ? status.Downloading : undefined;
  const percent = typeof transfer === 'number' ? transfer : transfer?.progress;
  const progress = percent !== undefined && Number.isFinite(percent)
    ? Math.min(100, Math.max(0, percent)) : undefined;
  const state = status === 'Available' ? 'available'
    : status === 'Missing' ? 'not_downloaded'
    : 'Corrupted' in status ? 'corrupted'
    : 'Error' in status ? 'error'
    : 'downloading';
  return (
    <ModelCard
      {...props}
      status={state}
      sizeLabel={size > 0 ? formatFileSize(size) : undefined}
      progress={progress}
      transferDetail={size > 0 && progress !== undefined
        ? `${formatFileSize(Math.round(size * progress / 100))} / ${formatFileSize(size)}`
        : undefined}
    />
  );
}

/** The managers own transfers and selection. This view only reflects their status. */
export function ModelCard({
  status,
  sizeLabel,
  progress = 0,
  transferDetail,
  displayName,
  tagline,
  selected,
  saving = false,
  recommended,
  badge,
  children,
  onSelect,
  onDownload,
  onCancel,
  onDelete,
}: ModelCardProps) {
  const { t } = useI18n();
  const available = status === 'available';
  const corrupted = status === 'corrupted';
  const downloading = status === 'downloading';
  const action = t(downloading ? 'modelManagers.cancel' : corrupted ? 'modelManagers.reDownload'
    : status === 'error' ? 'modelManagers.retry' : status === 'incomplete' ? 'modelManagers.resume' : 'modelManagers.download');

  // Completion replaces Cancel with a different set of controls. Keep Delete
  // keyed separately so a second Enter can never remove the new download.
  const transferFocused = useRef(false);
  const select = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!available || !transferFocused.current) return;
    transferFocused.current = false;
    select.current?.focus({ preventScroll: true });
  }, [available]);

  return (
    <div aria-busy={saving} className={cn(
      'relative rounded-lg border bg-af-panel p-3 transition-colors',
      available && selected ? 'border-af-accent' : 'border-af-border-strong',
      available && !saving && 'hover:border-af-accent hover:bg-af-hover',
    )}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <h3 className="min-w-0 text-sm font-semibold text-af-text [overflow-wrap:anywhere]">
            {available ? (
              // The stretched target leaves Delete independent. Keep focus
              // through the async save; disabling the button would blur it.
              <button
                ref={select}
                type="button"
                aria-pressed={selected}
                aria-disabled={saving}
                aria-label={`Select ${displayName}`}
                onClick={saving ? undefined : onSelect}
                className="rounded-sm text-left after:absolute after:inset-0 after:rounded-lg aria-disabled:cursor-wait"
              >
                {displayName}
              </button>
            ) : displayName}
          </h3>
          {recommended && (
            <span className="rounded-full bg-af-accent/10 px-2 py-0.5 text-[11px] font-medium text-af-accent">{t('modelManagers.recommended')}</span>
          )}
          {badge && (
            <span className={cn(
              'rounded-full px-2 py-0.5 text-[11px] font-medium',
              badge.color === 'green' ? 'bg-af-success/10 text-af-success' :
                badge.color === 'orange' ? 'bg-af-warning/10 text-af-warning' : 'bg-af-panel-2 text-af-text-2',
            )}>{badge.label}</span>
          )}
        </div>
        <div className="flex min-h-8 flex-wrap items-center gap-1.5 text-xs font-medium">
          {available ? (
            <>
              <span className={cn('inline-flex items-center gap-1', selected ? 'text-af-accent' : 'text-af-success')}>
                <Check className="h-3.5 w-3.5" /> {t(selected ? 'modelManagers.selected' : 'modelManagers.ready')}
              </span>
              {onDelete && (
                <Button
                  key="delete"
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  className="text-af-text-3 hover:bg-af-danger/10 hover:text-af-danger"
                  aria-label={`Delete ${displayName}`}
                  title={`Delete ${displayName} to free up space`}
                  disabled={saving}
                  onClick={onDelete}
                >
                  <Trash2 />
                </Button>
              )}
            </>
          ) : (
            <>
              {corrupted && onDelete && (
                <Button key="delete" type="button" variant="danger-ghost" size="sm" aria-label={`Delete ${displayName}`} disabled={saving} onClick={onDelete}>
                  {t('modelManagers.delete')}
                </Button>
              )}
              <Button
                key="transfer"
                type="button"
                size="sm"
                variant={downloading ? 'outline' : 'primary'}
                aria-label={downloading ? `Cancel ${displayName} download` : `${action} ${displayName}`}
                disabled={saving}
                onFocus={() => { transferFocused.current = true; }}
                onBlur={() => { transferFocused.current = false; }}
                onClick={downloading ? onCancel : onDownload}
              >
                {action}
              </Button>
            </>
          )}
        </div>
      </div>
      {tagline && <p className="mt-1 text-[13px] leading-5 text-af-text-2 [overflow-wrap:anywhere]">{tagline}</p>}
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1.5 text-xs text-af-text-3">
        {sizeLabel && <span className="inline-flex items-center gap-1"><HardDrive size={14} /> {sizeLabel}</span>}
        {children}
      </div>
      {(corrupted || status === 'error') && (
        <p className="mt-2 text-xs text-af-danger">{t(corrupted ? 'modelManagers.fileCorrupted' : 'modelManagers.downloadFailed')}</p>
      )}
      {status === 'incomplete' && (
        <p className="mt-2 text-xs text-af-warning">{t('modelManagers.downloadInterrupted')}</p>
      )}
      {downloading && (
        <div className="mt-3 space-y-1.5 text-xs tabular-nums">
          <div className="flex flex-wrap items-center justify-between gap-x-2">
            <span className="font-medium text-af-accent">{t('common.downloading')} · {Math.round(progress)}%</span>
            {transferDetail && <span className="text-af-text-3">{transferDetail}</span>}
          </div>
          <Progress aria-label={t('modelManagers.downloadingModelLabel', { model: displayName })} value={progress} />
        </div>
      )}
    </div>
  );
}
