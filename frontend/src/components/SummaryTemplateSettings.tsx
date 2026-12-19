'use client';

import { useState } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { tNow, useI18n, type MessageKey } from '@/i18n';
import { TemplateEditorModal } from '@/components/MeetingDetails/TemplateEditorModal';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { IconButton } from '@/components/ui/icon-button';
import { useTemplates } from '@/hooks/meeting-details/useTemplates';
import { deleteCustomTemplate, setDefaultTemplate, type TemplateInfo } from '@/lib/summary-templates';

type Templates = ReturnType<typeof useTemplates>;

export function SummaryTemplateSettings() {
  const { t } = useI18n();
  const templates = useTemplates();
  return (
    <section className="rounded-2xl border border-af-border bg-af-panel-2/40 p-5">
      <h3 className="text-[15px] font-semibold text-af-text">{t('summaries.templates')}</h3>
      <p className="mt-0.5 text-[13px] leading-relaxed text-af-text-3">
        {t('summaries.templatesDescription')}
      </p>
      <TemplateList templates={templates} canSetDefault />
    </section>
  );
}

export function MeetingTemplateManager({ templates, opener, onClose }: {
  templates: Templates;
  opener?: HTMLButtonElement;
  onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className="max-w-2xl"
        onCloseAutoFocus={event => {
          event.preventDefault();
          opener?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('summaries.templates')}</DialogTitle>
          <DialogDescription>{t('summaries.managerDescription')}</DialogDescription>
        </DialogHeader>
        <TemplateList templates={templates} />
      </DialogContent>
    </Dialog>
  );
}

function TemplateList({ templates, canSetDefault }: { templates: Templates; canSetDefault?: boolean }) {
  const { t } = useI18n();
  const { availableTemplates, loadError, refreshTemplates } = templates;
  const [editor, setEditor] = useState<{ id: string | null; opener: HTMLButtonElement } | null>(null);
  const [deleting, setDeleting] = useState<TemplateInfo | null>(null);
  const [savingDefault, setSavingDefault] = useState<string | null>(null);
  const [error, setError] = useState<MessageKey | null>(null);

  const choose = async (id: string) => {
    if (savingDefault) return;
    setSavingDefault(id);
    setError(null);
    try {
      await setDefaultTemplate(id);
      toast.success(tNow('summaries.defaultSaved'));
    } catch {
      const message = 'summaries.defaultSaveFailed';
      setError(message);
      // The user may already have navigated from Settings to a meeting.
      toast.error(tNow(message));
    } finally {
      setSavingDefault(null);
    }
  };

  const remove = async () => {
    if (!deleting) return;
    setError(null);
    try {
      await deleteCustomTemplate(deleting.id);
      toast.success(tNow('summaries.templateDeleted'));
    } catch {
      setError('summaries.failedToDeleteTemplate');
    }
  };

  const fallbackName = availableTemplates.find(t => t.id === 'standard_meeting' && t.id !== deleting?.id)?.name
    ?? 'Standard Meeting Notes';

  return (
    <div className="min-w-0">
      <div className="my-3 flex flex-wrap items-center justify-between gap-2">
        <Button
          variant="secondary"
          size="sm"
          disabled={!availableTemplates.length || loadError || !!savingDefault}
          onClick={event => { setError(null); setEditor({ id: null, opener: event.currentTarget }); }}
        >
          <Plus />
          {t('summaries.newTemplate')}
        </Button>
        {loadError && <Button variant="secondary" size="sm" onClick={refreshTemplates}>{t('common.retry')}</Button>}
      </div>
      {loadError ? (
        <p role="alert" className="text-[13px] text-af-danger">{t('summaries.templatesLoadFailed')}</p>
      ) : !availableTemplates.length ? (
        <p role="status" className="text-[13px] text-af-text-3">{t('summaries.loadingTemplates')}</p>
      ) : (
        <ul aria-label={t('summaries.templates')} className="divide-y divide-af-border">
          {availableTemplates.map(template => (
            <li key={template.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-3 last:pb-0">
              <div className="min-w-0 flex-[1_1_14rem]">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium text-af-text [overflow-wrap:anywhere]">{template.name}</span>
                  {template.isDefault && <Badge variant="accent" size="xs">{t('summaries.defaultBadge')}</Badge>}
                </div>
                <p className="mt-0.5 text-xs leading-relaxed text-af-text-3 [overflow-wrap:anywhere]">
                  {t(template.isCustom ? 'summaries.customBadge' : 'summaries.builtInBadge')} · {template.description}
                </p>
              </div>
              <div className="flex items-center gap-1">
                {canSetDefault && !template.isDefault && (
                  <Button
                    variant="ghost"
                    size="xs"
                    aria-label={t('summaries.setDefaultNamed', { name: template.name })}
                    loading={savingDefault === template.id}
                    disabled={!!savingDefault}
                    onClick={() => choose(template.id)}
                  >
                    {t('summaries.setDefault')}
                  </Button>
                )}
                {template.isCustom && (
                  <>
                    <Button
                      variant="ghost"
                      size="xs"
                      aria-label={t('summaries.editNamed', { name: template.name })}
                      disabled={!!savingDefault}
                      onClick={event => { setError(null); setEditor({ id: template.id, opener: event.currentTarget }); }}
                    >
                      <Pencil className="size-3.5" />
                      {t('common.edit')}
                    </Button>
                    <IconButton
                      label={t('summaries.deleteTemplate', { name: template.name })}
                      icon={<Trash2 />}
                      size="icon-xs"
                      variant="danger-ghost"
                      disabled={!!savingDefault}
                      onClick={() => setDeleting(template)}
                    />
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {error && <p role="alert" className="mt-3 text-[13px] text-af-danger">{t(error)}</p>}
      {editor && (
        <TemplateEditorModal
          editId={editor.id}
          opener={editor.opener}
          onClose={() => setEditor(null)}
          availableTemplates={availableTemplates}
        />
      )}
      {deleting && (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setDeleting(null)}
          title={t('summaries.deleteTemplateTitle')}
          description={(
            <span className="[overflow-wrap:anywhere]">
              {deleting.isDefault
                ? t('summaries.deleteDefaultBody', { name: deleting.name, fallback: fallbackName })
                : t('summaries.deleteTemplateBody', { name: deleting.name })}
            </span>
          )}
          confirmLabel={t('summaries.deleteTemplateAction')}
          variant="danger"
          onConfirm={remove}
        />
      )}
    </div>
  );
}
