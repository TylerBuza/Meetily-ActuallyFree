"use client"

import { useEffect, useState } from "react"
import { Switch } from "./ui/switch"
import { Badge } from "./ui/badge"
import { Input } from "./ui/input"
import { invoke } from "@tauri-apps/api/core"
import { Radar, Workflow } from "lucide-react"
import { toast } from "sonner"
import { useLabs } from "@/hooks/useLabs"
import { setLabsFeature } from "@/lib/labs-features"
import { tNow, useI18n } from "@/i18n"

interface MeetingDetectionSettings {
  enabled: boolean;
  interval_secs: number;
  meeting_apps: string[];
  ignored_apps: string[];
  notify: boolean;
}

/**
 * Meeting Detection settings panel. Native detection owns the platform signal.
 * Fully on-device. Persisted install-locally via Rust.
 */
export function MeetingDetectionSettings() {
  const { t } = useI18n();
  const [md, setMd] = useState<MeetingDetectionSettings | null>(null);
  const [ignoredInput, setIgnoredInput] = useState('');
  const { labs } = useLabs();
  const [automationBusy, setAutomationBusy] = useState(false);

  useEffect(() => {
    invoke<MeetingDetectionSettings>('get_meeting_detection_settings')
      .then((s) => {
        setMd(s);
        setIgnoredInput((s.ignored_apps || []).join(', '));
      })
      .catch((e) => console.error('Failed to load meeting detection settings:', e));
  }, []);

  const saveMd = async (next: MeetingDetectionSettings) => {
    setMd(next);
    try {
      await invoke('set_meeting_detection_settings', { settings: next });
      // Automation acts on detection's events; without detection it is off too.
      if (!next.enabled && labs.meetingAutomation) await setLabsFeature('meetingAutomation', false);
    } catch (e) {
      console.error('Failed to save meeting detection settings:', e);
    }
  };

  // Labs: turning automation on also turns detection on.
  const setAutomation = async (value: boolean) => {
    setAutomationBusy(true);
    try {
      await setLabsFeature('meetingAutomation', value);
      if (value && md && !md.enabled) setMd({ ...md, enabled: true });
    } catch (error) {
      toast.error(tNow('labs.couldNotChangeAutomation'), { description: error instanceof Error ? error.message : String(error) });
    } finally {
      setAutomationBusy(false);
    }
  };

  if (!md) {
    return <div className="max-w-2xl mx-auto p-6 text-af-text-3">{t('common.loading')}</div>;
  }

  return (
    <div className="space-y-6">
      <div className="rounded-2xl border border-af-border bg-af-panel-2/40 p-5">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h3 className="mb-1 flex items-center gap-2 text-[15px] font-semibold text-af-text">
              <Radar className="h-5 w-5 shrink-0 text-af-accent" />
              <label htmlFor="meeting-detection">{t('labs.meetingDetectionTitle')}</label>
            </h3>
            <p id="meeting-detection-help" className="text-[13px] leading-relaxed text-af-text-3">
              {t('labs.meetingDetectionDescription')}
            </p>
          </div>
          <Switch
            id="meeting-detection"
            aria-describedby="meeting-detection-help"
            checked={md.enabled}
            onCheckedChange={(v) => saveMd({ ...md, enabled: v })}
          />
        </div>

        {md.enabled && (
          <div className="mt-5 space-y-4">
            <div className="flex items-center justify-between gap-4">
              <label htmlFor="detection-interval" className="text-sm text-af-text-2">{t('labs.checkEvery')}</label>
              <div className="flex items-center gap-2">
                <Input
                  id="detection-interval"
                  aria-describedby="detection-unit"
                  type="number"
                  min={3}
                  max={3600}
                  value={md.interval_secs}
                  onChange={(e) => setMd({ ...md, interval_secs: Number(e.target.value) || 15 })}
                  onBlur={() => saveMd({ ...md, interval_secs: Math.min(3600, Math.max(3, md.interval_secs || 15)) })}
                  className="w-20 bg-af-panel tabular-nums"
                />
                <span id="detection-unit" className="text-sm text-af-text-3">{t('labs.seconds')}</span>
              </div>
            </div>

            <div className="flex items-center justify-between gap-4">
              <label htmlFor="detection-notify" className="text-sm text-af-text-2">{t('labs.alsoSendNotification')}</label>
              <Switch id="detection-notify" checked={md.notify} onCheckedChange={(v) => saveMd({ ...md, notify: v })} />
            </div>

            <div>
              <label htmlFor="detection-ignored-apps" className="mb-1 block text-sm text-af-text-2">
                {t('labs.ignoreApps')}
              </label>
              <Input
                id="detection-ignored-apps"
                type="text"
                value={ignoredInput}
                onChange={(e) => setIgnoredInput(e.target.value)}
                onBlur={() =>
                  saveMd({
                    ...md,
                    ignored_apps: ignoredInput
                      .split(',')
                      .map((s) => s.trim())
                      .filter(Boolean),
                  })
                }
                placeholder={t('labs.ignoreAppsPlaceholder', { apps: 'obs64, teamviewer' })}
                className="bg-af-panel"
              />
              <p className="mt-2 text-xs leading-relaxed text-af-text-3 [overflow-wrap:anywhere]">
                {t('labs.watchedApps', { apps: md.meeting_apps.join(', ') })}
              </p>
              <p className="text-xs text-af-text-3 mt-1">
                {t('labs.browserDetection', { apps: 'chrome.exe, msedge.exe, firefox.exe' })}
              </p>
            </div>
          </div>
        )}
      </div>

      <div className="flex items-start gap-4 rounded-2xl border border-af-border bg-af-panel-2/40 p-5">
        <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-af-accent/[0.12] text-af-accent">
          <Workflow className="h-[18px] w-[18px]" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="flex items-center gap-2 text-[15px] font-semibold text-af-text">
            {t('labs.startStopAutomatically')}
            <Badge variant="accent" size="xs">{t('labs.badgeLabs')}</Badge>
          </h3>
          <p className="mt-0.5 text-[13px] leading-relaxed text-af-text-3">
            {t('labs.startStopAutomaticallyDescription')}
          </p>
        </div>
        <Switch
          checked={labs.meetingAutomation}
          disabled={automationBusy}
          onCheckedChange={(value) => void setAutomation(value)}
          aria-label={t('labs.startStopAutomatically')}
          className="mt-1 shrink-0"
        />
      </div>
    </div>
  );
}
