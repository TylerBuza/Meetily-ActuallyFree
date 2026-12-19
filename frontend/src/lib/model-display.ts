/** The native catalogue serializes Downloading { progress: u8 }, whereas
 * progress events put a number in the card. Both represent percent, not bytes.
 * Read either form for the text and accessibility value without changing IPC. */
export function modelDownloadPercent(value: unknown): number {
  const percent = value && typeof value === 'object' && 'progress' in value ? value.progress : value;
  return typeof percent === 'number' && Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0;
}

/** Tauri can reject with the native string directly. Keep that diagnostic
 * separate from any fallback label so switching languages leaves it intact. */
export function modelErrorDetail(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === 'string' ? error : '';
}
