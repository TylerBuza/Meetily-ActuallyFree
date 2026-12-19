import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { tNow } from '@/i18n/translate';
import { listTemplates, onTemplatesChanged, waitForTemplateChange, type TemplateInfo } from '@/lib/summary-templates';

export function useTemplates(meetingId?: string) {
  const [rows, setRows] = useState<TemplateInfo[]>([]);
  const availableTemplates = useMemo(() => [...rows].sort((a, b) =>
    Number(b.isDefault) - Number(a.isDefault) || Number(b.isCustom) - Number(a.isCustom) || a.name.localeCompare(b.name)
  ), [rows]);
  const [loadError, setLoadError] = useState(false);
  const [selection, setSelection] = useState<{ meetingId: string; id: string } | null>(null);
  const read = useRef(0);

  const refreshTemplates = useCallback(async () => {
    const request = ++read.current;
    setLoadError(false);
    try {
      await waitForTemplateChange();
      if (request !== read.current) return;
      const templates = await listTemplates();
      if (request !== read.current) return;
      if (templates.filter(template => template.isDefault).length !== 1) throw new Error('Invalid template default');
      setRows(templates);
      setSelection(current => current && templates.some(t => t.id === current.id) ? current : null);
    } catch {
      if (request === read.current) setLoadError(true);
    }
  }, []);

  useEffect(() => {
    setSelection(null);
    void refreshTemplates();
    const unsubscribe = onTemplatesChanged((command, id) => {
      if (command === 'api_delete_custom_template') {
        // Removing a legacy override can reveal a built-in with the same ID.
        setSelection(current => current?.id === id ? null : current);
        setRows(current => current.filter(t => t.id !== id));
      } else if (command === 'api_set_default_template') {
        setRows(current => current.map(t => ({ ...t, isDefault: t.id === id })));
      }
      void refreshTemplates();
    });
    return () => {
      ++read.current;
      unsubscribe();
    };
  }, [meetingId, refreshTemplates]);

  const handleTemplateSelection = useCallback((id: string, name: string) => {
    const chosen = availableTemplates.find(template => template.id === id);
    if (!meetingId || !chosen) return;
    setSelection(chosen.isDefault ? null : { meetingId, id });
    toast.success(tNow('feedback.usingTemplateForSummary', { template: name }));
  }, [availableTemplates, meetingId]);

  // The picker shows the current default; only an explicit choice belongs in
  // the request. Native code resolves null even before the first list reply.
  const templateOverride = selection && selection.meetingId === meetingId ? selection.id : null;
  const selectedTemplate = templateOverride ?? availableTemplates.find(t => t.isDefault)?.id ?? '';
  return {
    availableTemplates,
    selectedTemplate,
    templateOverride,
    handleTemplateSelection,
    loadError,
    refreshTemplates,
  };
}
