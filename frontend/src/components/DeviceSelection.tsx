import React, { useEffect, useRef } from 'react';
import { ChevronRight, Mic, Volume2 } from 'lucide-react';
import { LiveAudioVisualizer } from './LiveAudioVisualizer';
import { Popover, PopoverAnchor, PopoverContent } from './ui/popover';
import { toDeviceOptionValue } from '@/lib/audio-devices';
import { isComposing, preventImeDismiss } from '@/lib/keyboard';
import { useI18n } from '@/i18n';

export interface AudioDevice {
  name: string;
  device_type: 'Input' | 'Output';
}

export interface SelectedDevices {
  micDevice: string | null;
  systemDevice: string | null;
}

export interface AudioLevelData {
  device_name: string;
  device_type: string;
  rms_level: number;
  peak_level: number;
  is_active: boolean;
}

export interface AudioLevelUpdate {
  timestamp: number;
  levels: AudioLevelData[];
}

export function AudioDeviceCard({
  kind,
  label,
  volumeLabel,
  levelLabel,
  deviceName,
  devices,
  selectedValue,
  open,
  onOpenChange,
  onSelect,
  disabled,
  note,
  unavailable,
  gain,
  onGainLive,
  onGainCommit,
  rmsLevel,
  peakLevel,
  levelTick,
  meterActive = true,
  source,
  hideDevice = false,
}: {
  kind: 'mic' | 'system';
  label: string;
  volumeLabel: string;
  levelLabel: string;
  deviceName: string;
  devices: AudioDevice[];
  selectedValue: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (value: string) => void;
  disabled?: boolean;
  note?: string | null;
  unavailable?: string | null;
  gain?: number;
  onGainLive?: (value: number) => void;
  onGainCommit?: (value: number) => void;
  rmsLevel: number;
  peakLevel: number;
  /** Preview sample clock. Omit it to use the live recording meter. */
  levelTick?: number;
  meterActive?: boolean;
  /** Which audio to record (system audio: everything, or only chosen apps). */
  source?: React.ReactNode;
  /** The device is not used, e.g. while only chosen apps are recorded. */
  hideDevice?: boolean;
}) {
  const { t } = useI18n();
  const trigger = useRef<HTMLButtonElement>(null);
  const choices = useRef<HTMLDivElement>(null);
  const focusOnOpen = useRef(false);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const closeTimer = useRef<number | null>(null);
  const openTimer = useRef<number | null>(null);
  const Icon = kind === 'mic' ? Mic : Volume2;
  const showVolume = typeof gain === 'number' && onGainLive && onGainCommit;

  const cancelClose = () => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  };
  const cancelOpen = () => {
    if (openTimer.current !== null) {
      window.clearTimeout(openTimer.current);
      openTimer.current = null;
    }
  };
  const scheduleClose = () => {
    cancelOpen();
    cancelClose();
    closeTimer.current = window.setTimeout(() => {
      if (!choices.current?.contains(document.activeElement)) onOpenChangeRef.current(false);
    }, 150);
  };
  const focusChoice = () => {
    const menu = choices.current;
    (menu?.querySelector<HTMLButtonElement>('[aria-checked=true]') ?? menu?.querySelector('button'))?.focus();
  };
  const revealMenu = (immediate = false) => {
    if (disabled) return;
    cancelClose();
    if (immediate) {
      cancelOpen();
      if (open) focusChoice();
      else {
        focusOnOpen.current = true;
        onOpenChangeRef.current(true);
      }
      return;
    }
    if (open || openTimer.current !== null) return;
    openTimer.current = window.setTimeout(() => {
      openTimer.current = null;
      focusOnOpen.current = false;
      onOpenChangeRef.current(true);
    }, 90);
  };

  useEffect(() => () => {
    cancelClose();
    cancelOpen();
  }, []);

  return (
    <div className="w-full max-w-[320px] rounded-2xl border border-af-border-strong bg-af-elevated">
      {!hideDevice && (
        // A separate portal lets the list flip to the left or scroll without
        // widening the volume panel or being clipped by its scroll container.
        <Popover open={open && !disabled} onOpenChange={onOpenChange}>
          <PopoverAnchor asChild>
            <button
              ref={trigger}
              type="button"
              disabled={disabled}
              aria-expanded={open}
              aria-haspopup="dialog"
              onMouseEnter={() => revealMenu()}
              onMouseLeave={scheduleClose}
              onClick={() => revealMenu(true)}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowRight' && event.key !== 'ArrowDown') return;
                event.preventDefault();
                revealMenu(true);
              }}
              className="flex w-full items-center gap-3 rounded-t-[15px] px-3.5 py-3 text-left hover:bg-af-hover focus-visible:outline-offset-[-3px] disabled:cursor-default disabled:hover:bg-transparent aria-expanded:bg-af-hover"
            >
              <span className="min-w-0 flex-1">
                <span className="block text-xs font-medium text-af-text-3">{label}</span>
                <span className="mt-0.5 block text-[13px] font-medium text-af-text [overflow-wrap:anywhere]">{deviceName}</span>
              </span>
              {!disabled && <ChevronRight size={16} className="shrink-0 text-af-text-3" />}
            </button>
          </PopoverAnchor>
          {open && !disabled && (
            <PopoverContent
              side="right"
              align="start"
              collisionPadding={12}
               aria-label={t('recording.devicesAria', { label })}
              className="max-h-[min(18rem,var(--radix-popover-content-available-height))] w-[280px] max-w-[var(--radix-popover-content-available-width)] overflow-y-auto overscroll-contain p-1"
              onMouseEnter={cancelClose}
              onMouseLeave={scheduleClose}
              onOpenAutoFocus={(event) => {
                event.preventDefault();
                if (focusOnOpen.current) focusChoice();
              }}
              onCloseAutoFocus={(event) => event.preventDefault()}
               onEscapeKeyDown={(event) => {
                 preventImeDismiss(event);
                 if (!event.defaultPrevented) trigger.current?.focus();
               }}
              onInteractOutside={(event) => {
                if (trigger.current?.contains(event.target as Node)) event.preventDefault();
              }}
            >
              <div ref={choices} role="radiogroup" aria-label={label}>
                 {devices.length === 0 && <p className="px-3 py-3 text-[13px] text-af-text-3">{t('recording.noDevicesFound')}</p>}
                {devices.map((device) => {
                  const value = toDeviceOptionValue(device);
                  const selected = selectedValue === value;
                  return (
                    <button
                      key={value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => {
                        trigger.current?.focus();
                        onSelect(value);
                      }}
                      onKeyDown={(event) => {
                        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                        event.preventDefault();
                        const row = event.currentTarget;
                        const next = event.key === 'ArrowUp'
                          ? row.previousElementSibling ?? row.parentElement?.lastElementChild
                          : row.nextElementSibling ?? row.parentElement?.firstElementChild;
                        if (next instanceof HTMLButtonElement) next.focus();
                      }}
                      className="flex min-h-10 w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] hover:bg-af-hover focus-visible:outline-offset-[-2px] aria-checked:bg-af-accent/10 aria-checked:text-af-accent"
                    >
                      <Icon size={15} className="shrink-0 text-af-text-3" />
                      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{device.name}</span>
                      <span className={`h-4 w-4 shrink-0 rounded-full ${selected ? 'border-[5px] border-af-accent' : 'border border-af-text-3'}`} />
                    </button>
                  );
                })}
              </div>
            </PopoverContent>
          )}
        </Popover>
      )}

      {source && (
        <div className={`px-3.5 py-3${hideDevice ? '' : ' border-t border-[var(--af-border)]'}`}>
          <div className="mb-2 text-[12px] font-medium text-[var(--af-text-3)]">{hideDevice ? label : t('recording.recordSection')}</div>
          {source}
        </div>
      )}

      {showVolume && (
        <div className="border-t border-[var(--af-border)] px-3.5 py-3">
          <div className="mb-2 flex justify-between text-xs font-medium text-af-text-3">
            {volumeLabel}
            <span className="tabular-nums text-af-text">{gain.toFixed(1)}×</span>
          </div>
          <GainSlider
            value={gain}
            label={volumeLabel}
            disabled={disabled}
            onLive={onGainLive}
            onCommit={onGainCommit}
          />
        </div>
      )}

      <div className="border-t border-[var(--af-border)] px-3.5 py-3">
        <div className="mb-2 text-[12px] font-medium text-[var(--af-text-3)]">{levelLabel}</div>
        {levelTick === undefined ? (
          <LiveAudioVisualizer
            active={meterActive}
            source={kind === 'mic' ? 'mic' : 'system'}
            bars={18}
            fill
            className="w-full"
          />
        ) : (
          <LiveAudioVisualizer
            active
            source={kind === 'mic' ? 'mic' : 'system'}
            bars={18}
            fill
            feedRms={rmsLevel}
            feedPeak={peakLevel}
            feedTick={levelTick}
            displayGain={gain ?? 1}
            className="w-full"
          />
        )}
        {unavailable && (
          <p className="mt-2 text-[11px] text-[var(--af-text-3)]">{t('recording.deviceNotConnected', { device: unavailable })}</p>
        )}
        {note && <p className="mt-2 text-[11px] text-[var(--af-text-3)]">{note}</p>}
      </div>
    </div>
  );
}

function GainSlider({
  value,
  label,
  disabled,
  onLive,
  onCommit,
}: {
  value: number;
  label: string;
  disabled?: boolean;
  onLive: (value: number) => void;
  onCommit: (value: number) => void;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const pct = ((value - 0.5) / 2.5) * 100;

  const valueFromX = (clientX: number) => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return value;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return Math.round((0.5 + ratio * 2.5) * 10) / 10;
  };

  const nudge = (direction: number) => {
    const next = Math.min(3, Math.max(0.5, Math.round((value + direction * 0.1) * 10) / 10));
    onLive(next);
    onCommit(next);
  };

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-disabled={disabled}
      aria-valuemin={0.5}
      aria-valuemax={3}
      aria-valuenow={value}
      aria-valuetext={`${value.toFixed(1)}×`}
      onKeyDown={(event) => {
        if (disabled || isComposing(event)) return;
        if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
          event.preventDefault();
          nudge(1);
        } else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
          event.preventDefault();
          nudge(-1);
        }
      }}
      onPointerDown={(event) => {
        if (disabled || event.button !== 0) return;
        dragging.current = true;
        event.currentTarget.setPointerCapture(event.pointerId);
        onLive(valueFromX(event.clientX));
      }}
      onPointerMove={(event) => {
        if (!dragging.current) return;
        onLive(valueFromX(event.clientX));
      }}
      onPointerUp={(event) => {
        if (!dragging.current) return;
        dragging.current = false;
        const next = valueFromX(event.clientX);
        onLive(next);
        onCommit(next);
      }}
      onLostPointerCapture={() => { dragging.current = false; }}
      className={`relative mx-1.5 flex h-5 touch-none items-center rounded-sm ${disabled ? 'cursor-default opacity-50' : 'cursor-pointer'}`}
    >
      <span className="pointer-events-none absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded-full bg-af-border-strong" />
      <span className="pointer-events-none absolute left-0 top-1/2 h-1 -translate-y-1/2 rounded-full bg-[var(--af-accent)]" style={{ width: `${pct}%` }} />
      <span
        className="pointer-events-none absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-af-accent shadow-sm"
        style={{ left: `${pct}%` }}
      />
    </div>
  );
}
