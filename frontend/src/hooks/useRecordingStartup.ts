import { useCallback, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { SelectedDevices } from '@/components/DeviceSelection';
import { configService } from '@/services/configService';
import { getPendingCrashReport } from '@/services/crashReportService';

// Both reads can outlive a retry. Keep a slow attempt eligible until the user
// retries, then discard even a reply racing the next effect's cleanup.
function useStartupCheck<T>(read: (signal: AbortSignal) => Promise<T>, enabled: boolean) {
  type Check = { attempt: number; value: T | null; error: 'slow' | 'failed' | null };
  const [check, setCheck] = useState<Check>({ attempt: 0, value: null, error: null });
  const { attempt } = check;
  const retry = useCallback(() => {
    setCheck(current => current.error ? { attempt: current.attempt + 1, value: null, error: null } : current);
  }, []);

  useEffect(() => {
    if (!enabled) {
      setCheck(current => current.value === null && !current.error
        ? current : { attempt: current.attempt, value: null, error: null });
      return;
    }
    const controller = new AbortController();
    const publish = (value: T | null, error: Check['error']) => {
      if (controller.signal.aborted) return;
      setCheck(current => current.attempt === attempt ? { attempt, value, error } : current);
    };
    const timer = window.setTimeout(() => publish(null, 'slow'), 8000);
    void read(controller.signal).then(value => publish(value, null), () => publish(null, 'failed'))
      .finally(() => window.clearTimeout(timer));
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [attempt, enabled, read]);

  return { value: enabled ? check.value : null, error: enabled ? check.error : null, retry };
}

async function readStartup(signal: AbortSignal) {
  const status = await invoke<{ completed: boolean } | null>('get_onboarding_status');
  const completed = status?.completed === true;
  // A rejected diagnostic read is optional. A pending one can still return a
  // blocking report, so never publish the main shell between these two IPCs.
  const report = completed && !signal.aborted ? await getPendingCrashReport().catch(() => {
    if (!signal.aborted) console.warn('[Layout] Crash report check failed.');
    return null;
  }) : null;
  return { completed, report, signal };
}

async function readDevices(): Promise<SelectedDevices> {
  const { preferred_mic_device, preferred_system_device } = await configService.getRecordingPreferences();
  // Only explicit nulls mean "use the default". Missing settings must not
  // silently make an automatic recording use a different endpoint.
  for (const device of [preferred_mic_device, preferred_system_device]) {
    if (device !== null && typeof device !== 'string') throw new Error('Missing device preference');
  }
  return { micDevice: preferred_mic_device, systemDevice: preferred_system_device };
}

export function useRecordingStartup(isMinibar: boolean) {
  const startup = useStartupCheck(readStartup, !isMinibar);
  // Scope dialog results to this check. An old dismissal or store save can
  // finish after a replacement shell has resolved its own dialogs.
  const shell = startup.value?.signal;
  const [dismissedFor, setDismissedFor] = useState<AbortSignal>();
  const [acknowledgedFor, setAcknowledgedFor] = useState<AbortSignal>();
  const acknowledgeRecordingNotice = useCallback(() => {
    if (shell && !shell.aborted) setAcknowledgedFor(shell);
  }, [shell]);
  const acknowledged = !!shell && acknowledgedFor === shell;
  const pendingCrashReport = dismissedFor === shell ? null : startup.value?.report;
  const showShell = !isMinibar && !!startup.value && !pendingCrashReport;
  const devices = useStartupCheck(readDevices, showShell);
  const onboardingCompleted = startup.value?.completed === true;
  // Show the one-per-session recovery dialog only after the blocking dialogs.
  // An interrupted transcript can be recovered without a working audio setup.
  const dialogsResolved = showShell && onboardingCompleted && acknowledged;

  return {
    startupResolved: !!startup.value,
    startupError: startup.error,
    retryStartup: startup.retry,
    onboardingCompleted,
    pendingCrashReport,
    dismissReport: () => { if (shell && !shell.aborted) setDismissedFor(shell); },
    acknowledgeRecordingNotice,
    savedDevices: devices.value,
    retryDevices: acknowledged && devices.error ? devices.retry : null,
    recoveryAllowed: dialogsResolved,
    startAllowed: dialogsResolved && !!devices.value,
  };
}
