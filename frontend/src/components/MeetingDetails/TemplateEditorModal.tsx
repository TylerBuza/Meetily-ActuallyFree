'use client';

import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Plus, X } from 'lucide-react';
import { tNow, useI18n, type MessageKey } from '@/i18n';
import {
  getTemplateDefinition, saveCustomTemplate, type TemplateDefinition, type TemplateInfo, type TemplateSection,
} from '@/lib/summary-templates';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { IconButton } from '@/components/ui/icon-button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

type Format = TemplateSection['format'];

const FORMATS: Array<{ value: Format; label: MessageKey }> = [
  { value: 'list', label: 'summaries.formatList' },
  { value: 'paragraph', label: 'summaries.formatParagraph' },
  { value: 'table', label: 'summaries.formatTable' },
  { value: 'string', label: 'summaries.formatSingleLine' },
];

interface TemplateEditorModalProps {
  editId: string | null;
  opener: HTMLButtonElement;
  onClose: () => void;
  availableTemplates: TemplateInfo[];
}

const emptySection = (): TemplateSection => ({ title: '', instruction: '', format: 'list' });

export function TemplateEditorModal({
  editId,
  opener,
  onClose,
  availableTemplates,
}: TemplateEditorModalProps) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<TemplateDefinition>({ name: '', description: '', sections: [emptySection()] });
  const original = useRef(draft);
  const nameInput = useRef<HTMLInputElement>(null);
  const editorFocus = useRef<HTMLElement | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [loading, setLoading] = useState(!!editId);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState<MessageKey | { detail: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const { name, description, sections } = draft;

  useEffect(() => {
    if (!editId) return;
    let disposed = false;
    setError(null);
    void getTemplateDefinition(editId).then((definition) => {
      if (disposed) return;
      original.current = definition;
      setDraft(definition);
      setLoading(false);
    }).catch(() => {
      if (!disposed) setError('summaries.templateLoadFailed');
    });
    return () => { disposed = true; };
  }, [editId, reload]);

  const setSections = (update: (previous: TemplateSection[]) => TemplateSection[]) => {
    setDraft(previous => ({ ...previous, sections: update(previous.sections) }));
  };
  const updateSection = (i: number, patch: Partial<TemplateSection>) => {
    setSections(previous => previous.map((s, idx) => idx === i ? { ...s, ...patch } : s));
  };

  // Compare the complete JSON only on dismissal. Immutable edits keep the
  // loaded definition intact, including through failed saves and retries.
  const requestClose = () => {
    if (saving || confirmDiscard) return;
    if (loading || JSON.stringify(draft) === JSON.stringify(original.current)) onClose();
    else setConfirmDiscard(true);
  };

  const save = async () => {
    if (loading || saving || confirmDiscard) return;
    if (!name.trim()) return setError('summaries.templateNameRequired');
    if (!description.trim()) return setError('summaries.templateDescriptionRequired');
    if (!sections.length || sections.some(s => !s.title.trim() || !s.instruction.trim())) {
      return setError('summaries.templateSectionRequired');
    }
    if (availableTemplates.some(t => t.id !== editId && t.name.trim().toLowerCase() === name.trim().toLowerCase())) {
      return setError('summaries.templateNameTaken');
    }
    setError(null);
    setSaving(true);
    try {
      await saveCustomTemplate(editId, { ...draft, name: name.trim(), description: description.trim() });
      toast.success(tNow('summaries.templateSaved'));
      onClose();
    } catch (e) {
      setError(typeof e === 'string' && e ? { detail: e } : 'summaries.failedToSaveTemplate');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={open => { if (!open) requestClose(); }}>
      <DialogContent
        className="max-w-2xl gap-5"
        showCloseButton={!saving}
        onFocusCapture={event => {
          if (event.target !== event.currentTarget) editorFocus.current = event.target;
        }}
        onPointerDownOutside={event => {
          // Radix still requests dismissal. Suppress the mouse press that would
          // otherwise blur Keep editing just after the confirmation opens.
          event.detail.originalEvent.preventDefault();
        }}
        onCloseAutoFocus={event => {
          event.preventDefault();
          opener.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>{t(editId ? 'summaries.editTitle' : 'summaries.newTitle')}</DialogTitle>
          <DialogDescription>
            {t('summaries.editorDescription')}
          </DialogDescription>
        </DialogHeader>

        {loading ? (
          error ? (
            <Button variant="secondary" onClick={() => setReload(n => n + 1)}>{t('common.retry')}</Button>
          ) : (
            <p role="status" className="text-sm text-af-text-3">{t('summaries.loadingTemplate')}</p>
          )
        ) : (
          <fieldset className="min-w-0 space-y-4" disabled={saving}>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="template-name" className="text-xs font-medium text-af-text-2">{t('summaries.templateName')}</label>
                <Input
                  ref={nameInput}
                  id="template-name"
                  value={name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  placeholder={t('summaries.templateNamePlaceholder')}
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="template-description" className="text-xs font-medium text-af-text-2">{t('summaries.description')}</label>
                <Input
                  id="template-description"
                  value={description}
                  onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                  placeholder={t('summaries.descriptionPlaceholder')}
                />
              </div>
            </div>
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-af-text-2">{t('summaries.sections')}</span>
                <Button variant="ghost" size="xs" onClick={() => setSections(p => [...p, emptySection()])}>
                  <Plus />
                  {t('summaries.addSection')}
                </Button>
              </div>
              {sections.map((section, i) => (
                <fieldset key={i} className="min-w-0 space-y-2 rounded-xl border border-af-border p-3">
                  <legend className="sr-only">{t('summaries.sectionNumber', { number: i + 1 })}</legend>
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      value={section.title}
                      onChange={(e) => updateSection(i, { title: e.target.value })}
                      placeholder={t('summaries.sectionTitlePlaceholder')}
                      aria-label={t('summaries.sectionTitle')}
                      className="min-w-0 flex-[1_1_10rem]"
                    />
                    <Select value={section.format} disabled={saving} onValueChange={(value) => updateSection(i, { format: value as Format })}>
                      <SelectTrigger className="w-36 shrink-0" aria-label={t('summaries.sectionFormat')}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {FORMATS.map((format) => (
                          <SelectItem key={format.value} value={format.value}>{t(format.label)}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {sections.length > 1 && (
                      <IconButton
                        label={t('summaries.removeSection')}
                        icon={<X />}
                        tooltip={false}
                        className="shrink-0 text-af-text-3"
                        onClick={() => setSections(p => p.filter((_, idx) => idx !== i))}
                      />
                    )}
                  </div>
                  <Textarea
                    value={section.instruction}
                    onChange={(e) => updateSection(i, { instruction: e.target.value })}
                    rows={2}
                    placeholder={t('summaries.sectionInstructionPlaceholder')}
                    aria-label={t('summaries.sectionInstruction')}
                    className="resize-y"
                  />
                  <details className="text-xs text-af-text-3">
                    <summary className="cursor-pointer">{t('summaries.itemFormatOptional')}</summary>
                    <Textarea
                      className="mt-2 resize-y"
                      aria-label={t('summaries.itemFormat')}
                      placeholder={t('summaries.itemFormatPlaceholder')}
                      value={section.item_format ?? section.example_item_format ?? ''}
                      onChange={(event) => {
                        const key = section.item_format == null && section.example_item_format != null ? 'example_item_format' : 'item_format';
                        updateSection(i, { [key]: event.target.value || undefined });
                      }}
                    />
                  </details>
                </fieldset>
              ))}
            </div>
          </fieldset>
        )}

        {error && <p role="alert" className="text-sm text-af-danger">{typeof error === 'string' ? t(error) : error.detail}</p>}
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="ghost" disabled={saving}>{t('common.cancel')}</Button>
          </DialogClose>
          <Button onClick={save} loading={saving} disabled={loading}>
            {t('summaries.saveTemplate')}
          </Button>
        </DialogFooter>
      </DialogContent>
      {confirmDiscard && (
        <ConfirmDialog
          open
          title={t('summaries.discardTitle')}
          description={t('summaries.discardBody')}
          cancelLabel={t('summaries.keepEditing')}
          confirmLabel={t('summaries.discardChanges')}
          variant="danger"
          initialFocus="cancel"
          onOpenChange={setConfirmDiscard}
          onConfirm={onClose}
          onCloseAutoFocus={event => {
            event.preventDefault();
            // A removed section can take the last focused control with it.
            const control = editorFocus.current;
            (control?.isConnected ? control : nameInput.current)?.focus();
          }}
        />
      )}
    </Dialog>
  );
}

export default TemplateEditorModal;
