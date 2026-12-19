'use client';

import { useState } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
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
  const templates = useTemplates();
  return (
    <section className="rounded-2xl border border-af-border bg-af-panel-2/40 p-5">
      <h3 className="text-[15px] font-semibold text-af-text">Summary templates</h3>
      <p className="mt-0.5 text-[13px] leading-relaxed text-af-text-3">
        New summaries, including automatic ones, use the default. Change it for one meeting in Summary options.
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
          <DialogTitle>Summary templates</DialogTitle>
          <DialogDescription>Manage your templates here. Set the default in Settings → Summaries.</DialogDescription>
        </DialogHeader>
        <TemplateList templates={templates} />
      </DialogContent>
    </Dialog>
  );
}

function TemplateList({ templates, canSetDefault }: { templates: Templates; canSetDefault?: boolean }) {
  const { availableTemplates, loadError, refreshTemplates } = templates;
  const [editor, setEditor] = useState<{ id: string | null; opener: HTMLButtonElement } | null>(null);
  const [deleting, setDeleting] = useState<TemplateInfo | null>(null);
  const [savingDefault, setSavingDefault] = useState<string | null>(null);
  const [error, setError] = useState('');

  const choose = async (id: string) => {
    if (savingDefault) return;
    setSavingDefault(id);
    setError('');
    try {
      await setDefaultTemplate(id);
      toast.success('Default template saved');
    } catch {
      const message = 'Could not save the default template. Your previous setting still applies.';
      setError(message);
      // The user may already have navigated from Settings to a meeting.
      toast.error(message);
    } finally {
      setSavingDefault(null);
    }
  };

  const remove = async () => {
    if (!deleting) return;
    setError('');
    try {
      await deleteCustomTemplate(deleting.id);
      toast.success('Template deleted');
    } catch {
      setError('Could not delete the template. Please try again.');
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
          onClick={event => { setError(''); setEditor({ id: null, opener: event.currentTarget }); }}
        >
          <Plus />
          New template
        </Button>
        {loadError && <Button variant="secondary" size="sm" onClick={refreshTemplates}>Retry</Button>}
      </div>
      {loadError ? (
        <p role="alert" className="text-[13px] text-af-danger">Could not load summary templates.</p>
      ) : !availableTemplates.length ? (
        <p role="status" className="text-[13px] text-af-text-3">Loading templates…</p>
      ) : (
        <ul aria-label="Summary templates" className="divide-y divide-af-border">
          {availableTemplates.map(template => (
            <li key={template.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-3 last:pb-0">
              <div className="min-w-0 flex-[1_1_14rem]">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium text-af-text [overflow-wrap:anywhere]">{template.name}</span>
                  {template.isDefault && <Badge variant="accent" size="xs">Default</Badge>}
                </div>
                <p className="mt-0.5 text-xs leading-relaxed text-af-text-3 [overflow-wrap:anywhere]">
                  {template.isCustom ? 'Custom' : 'Built-in'} · {template.description}
                </p>
              </div>
              <div className="flex items-center gap-1">
                {canSetDefault && !template.isDefault && (
                  <Button
                    variant="ghost"
                    size="xs"
                    aria-label={`Set ${template.name} as default`}
                    loading={savingDefault === template.id}
                    disabled={!!savingDefault}
                    onClick={() => choose(template.id)}
                  >
                    Set as default
                  </Button>
                )}
                {template.isCustom && (
                  <>
                    <Button
                      variant="ghost"
                      size="xs"
                      aria-label={`Edit ${template.name}`}
                      disabled={!!savingDefault}
                      onClick={event => { setError(''); setEditor({ id: template.id, opener: event.currentTarget }); }}
                    >
                      <Pencil className="size-3.5" />
                      Edit
                    </Button>
                    <IconButton
                      label={`Delete ${template.name}`}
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
      {error && <p role="alert" className="mt-3 text-[13px] text-af-danger">{error}</p>}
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
          title="Delete template?"
          description={(
            <span className="[overflow-wrap:anywhere]">
              Delete “{deleting.name}”?
              {deleting.isDefault && ` ${fallbackName} will become the default.`} Existing summaries will stay as they are.
            </span>
          )}
          confirmLabel="Delete template"
          variant="danger"
          onConfirm={remove}
        />
      )}
    </div>
  );
}
