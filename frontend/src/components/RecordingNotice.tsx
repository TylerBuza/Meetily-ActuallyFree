'use client';

import { useEffect, useState } from 'react';
import { load } from '@tauri-apps/plugin-store';
import { Mic } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useI18n } from '@/i18n';
import { UiLanguagePicker } from '@/components/settings/UiLanguagePicker';

const STORE = 'recording-notice.json';
const ACKNOWLEDGED = 'permanentlyAcknowledged';
const options = { autoSave: false, defaults: { [ACKNOWLEDGED]: false } };

/** Mounted by the main shell after setup, not by individual routes or the minibar. */
export function RecordingNotice({ onAcknowledged }: { onAcknowledged: () => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [remember, setRemember] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);

  useEffect(() => {
    let disposed = false;
    // A stalled store must still leave a way to acknowledge this session.
    // Once the notice is visible a late reply cannot bypass it.
    const timer = window.setTimeout(() => {
      disposed = true;
      setOpen(true);
    }, 8000);
    void load(STORE, options).then(async store => {
      if (disposed) return;
      const acknowledged = await store.get<boolean>(ACKNOWLEDGED);
      if (disposed) return;
      window.clearTimeout(timer);
      if (acknowledged === true) onAcknowledged();
      else setOpen(true);
    }).catch(() => {
      if (disposed) return;
      window.clearTimeout(timer);
      setOpen(true);
    });
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [onAcknowledged]);

  const acknowledge = async () => {
    if (saving) return;
    setSaving(true);
    setSaveFailed(false);
    try {
      if (remember) {
        const store = await load(STORE, options);
        await store.set(ACKNOWLEDGED, true);
        try {
          await store.save();
        } catch (error) {
          // A failed disk save must not leave the cached store claiming success.
          await store.set(ACKNOWLEDGED, false);
          throw error;
        }
      }
      setOpen(false);
      onAcknowledged();
    } catch (error) {
      console.error('Could not save recording notice preference:', error);
      setSaveFailed(true);
    } finally {
      setSaving(false);
    }
  };

  if (!open) return null;

  return (
    <Dialog open={open}>
      <DialogContent showCloseButton={false} onEscapeKeyDown={event => event.preventDefault()} onInteractOutside={event => event.preventDefault()}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Mic className="h-5 w-5 text-af-accent" /> {t('recording.beforeYouRecord')}</DialogTitle>
          <DialogDescription>{t('recording.recordingDisclosure')}</DialogDescription>
        </DialogHeader>
        <UiLanguagePicker compact />
        <div className="space-y-3 text-sm text-af-text-2">
          <p>{t('recording.noticeTellEveryone')}</p>
          <p>{t('recording.noticeLaws')}</p>
          <p>{t('recording.noticeNoConsent')}</p>
        </div>
        <label className="flex items-start gap-2 text-xs text-af-text-2">
          <Checkbox aria-label={t('recording.rememberNotice')} checked={remember} disabled={saving} onCheckedChange={checked => setRemember(checked === true)} />
          <span>{t('recording.rememberNotice')}</span>
        </label>
        {saveFailed && <p role="alert" className="text-xs text-af-danger">{t('recording.couldNotSavePreference')}</p>}
        <Button aria-label={t('recording.acknowledgeNotice')} onClick={acknowledge} disabled={saving}>{saving ? t('common.saving') : t('recording.iUnderstand')}</Button>
      </DialogContent>
    </Dialog>
  );
}
