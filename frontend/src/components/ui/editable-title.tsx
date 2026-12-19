'use client';

import { useEffect, useRef, useState } from 'react';
import { Pencil } from 'lucide-react';
import { useI18n } from '@/i18n';
import { isComposing } from '@/lib/keyboard';
import { cn } from '@/lib/utils';

/**
 * A page title you can click to rename. Enter or leaving the field saves,
 * Escape cancels. `onCommit` returns false to keep the field open (e.g. the
 * save failed).
 */
export function EditableTitle({
  value,
  onCommit,
  label,
  className,
}: {
  value: string;
  onCommit: (next: string) => Promise<boolean> | boolean;
  label?: string;
  className?: string;
}) {
  const { t } = useI18n();
  const fieldLabel = label ?? t('ui.title');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const ref = useRef<HTMLInputElement>(null);
  const title = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);

  useEffect(() => {
    if (!editing) setDraft(value);
  }, [value, editing]);

  useEffect(() => {
    if (editing) {
      ref.current?.focus();
      ref.current?.select();
    } else if (returnFocus.current) {
      returnFocus.current = false;
      title.current?.focus({ preventScroll: true });
    }
  }, [editing]);

  const commit = async () => {
    const next = draft.trim();
    if (!next || next === value) {
      setEditing(false);
      setDraft(value);
      return;
    }
    if (await onCommit(next)) setEditing(false);
  };

  if (editing) {
    return (
      <input
        ref={ref}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => {
          returnFocus.current = false;
          void commit();
        }}
        onKeyDown={(event) => {
          if (isComposing(event) || (event.key !== 'Enter' && event.key !== 'Escape')) return;
          event.preventDefault();
          returnFocus.current = true;
          if (event.key === 'Enter') void commit();
          if (event.key === 'Escape') {
            setDraft(value);
            setEditing(false);
          }
        }}
        aria-label={fieldLabel}
        className={cn(
          '-ml-1.5 h-8 w-full min-w-0 rounded-md border border-af-accent bg-af-panel-2 px-1.5 text-lg font-semibold tracking-tight text-af-text outline-none',
          className,
        )}
      />
    );
  }
  return (
    <button
      ref={title}
      type="button"
      onClick={() => setEditing(true)}
      className="group/title -ml-1.5 flex min-w-0 max-w-full items-center gap-2 justify-self-start rounded-md px-1.5 py-0.5 text-left hover:bg-af-hover"
      aria-label={t('ui.clickToRename', { label: fieldLabel, value })}
      title={value}
    >
      <h1 className={cn('truncate text-lg font-semibold tracking-tight text-af-text', className)}>{value}</h1>
      <Pencil className="h-3.5 w-3.5 shrink-0 text-af-text-3 opacity-0 transition-opacity group-hover/title:opacity-100 group-focus-visible/title:opacity-100" />
    </button>
  );
}
