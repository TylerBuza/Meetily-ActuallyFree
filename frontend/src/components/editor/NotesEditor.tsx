'use client';

/**
 * The rich-text editor behind meeting notes and the editable AI summary.
 * Themed through the --bn-* variables in globals.css. Content loads once per
 * mount (remount with a new `key` to load different content), and every edit
 * reports both BlockNote JSON (exact) and markdown (for search, export, AI).
 */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Block, PartialBlock } from '@blocknote/core';
import { GridSuggestionMenuController, SuggestionMenuController, useCreateBlockNote } from '@blocknote/react';
import { BlockNoteView } from '@blocknote/shadcn';
import '@blocknote/shadcn/style.css';
import { cn } from '@/lib/utils';
import { themeInfo, useAppTheme } from '@/lib/app-theme';
import { blocksToMarkdownSafely } from '@/lib/blocknote-markdown';
import { BlockNoteLayerProvider, blockNoteMenus, useBlockNoteLayer } from '@/components/editor/blocknote-menus';
import { Skeleton } from '@/components/ui/surface';

/** Space between a menu and the line, and between a menu and the window's edge. */
const MENU_GAP = 10;
const MENU_EDGE = 8;
/** A suggestion menu's height when there is room for all of it. */
const MENU_HEIGHT = 360;

/**
 * Opens a suggestion menu below the line when it fits there (or there is more
 * room below than above), otherwise above the line. BlockNote decides this
 * from the menu's measured height, which is only a sliver when it opens (its
 * items load a moment later), so near the bottom of the window the menu stayed
 * below the line, squeezed to nothing. The room on screen decides it here.
 */
const placeAgainstWindow = {
  name: 'placeAgainstWindow',
  fn({
    x,
    rects,
    elements,
  }: {
    x: number;
    rects: { floating: { width: number } };
    elements: { reference: { getBoundingClientRect(): { top: number; bottom: number } }; floating: HTMLElement };
  }) {
    const line = elements.reference.getBoundingClientRect();
    const below = window.innerHeight - line.bottom - MENU_GAP - MENU_EDGE;
    const above = line.top - MENU_GAP - MENU_EDGE;
    const opensBelow = below >= MENU_HEIGHT || below >= above;
    // Above the line the menu hangs from its bottom edge (globals.css), so it
    // stays against the line while its items load or filter.
    elements.floating.dataset.afMenuSide = opensBelow ? 'below' : 'above';
    elements.floating.style.maxHeight = `${Math.max(0, Math.min(MENU_HEIGHT, opensBelow ? below : above))}px`;
    return {
      x: Math.max(MENU_EDGE, Math.min(x, window.innerWidth - rects.floating.width - MENU_EDGE)),
      y: opensBelow ? line.bottom + MENU_GAP : line.top - MENU_GAP,
    };
  },
};

const suggestionMenuPlacement = { strategy: 'fixed' as const, placement: 'bottom-start' as const, middleware: [placeAgainstWindow] };

/**
 * The slash menu ("/" and the + button) and the emoji picker, drawn in the
 * page-level layer so the notes panel cannot clip them. BlockNote's defaults
 * otherwise; its own copies are turned off below.
 */
function EditorSuggestionMenus({ layer }: { layer: HTMLElement | null }) {
  if (!layer) return null;
  return createPortal(
    <>
      <SuggestionMenuController triggerCharacter="/" floatingOptions={suggestionMenuPlacement} />
      <GridSuggestionMenuController triggerCharacter=":" columns={10} minQueryLength={2} floatingOptions={suggestionMenuPlacement} />
    </>,
    layer,
  );
}

export interface NotesContent {
  json: Block[];
  markdown: string;
}

/** Hand off the exact edit before conversion can race navigation or more typing. */
export interface NotesDraft {
  json: Block[];
  markdown: Promise<string | undefined>;
}

export interface NotesEditorProps {
  initialBlocks?: unknown[] | null;
  initialMarkdown?: string | null;
  placeholder?: string;
  editable?: boolean;
  onChange?: (content: NotesContent) => void;
  onDraft?: (draft: NotesDraft) => void;
  onLoadError?: () => void;
  className?: string;
  /** Called once the initial content is in the editor. */
  onReady?: () => void;
}

// PartialBlock permits omitted types (legacy paragraphs). A scalar or an
// unrecognized object, however, can otherwise silently render as a blank line.
function isBlockList(value: unknown): value is PartialBlock[] {
  return Array.isArray(value) && value.every(block =>
    block && typeof block === 'object' &&
    (typeof block.type === 'string' || block.content != null) &&
    (block.content == null || typeof block.content === 'string' ||
      Array.isArray(block.content) || block.content.type === 'tableContent') &&
    (block.children == null || isBlockList(block.children)));
}

export function NotesEditor({
  initialBlocks,
  initialMarkdown,
  placeholder = 'Write your notes…',
  editable = true,
  onChange,
  onDraft,
  onLoadError,
  className,
  onReady,
}: NotesEditorProps) {
  const [theme] = useAppTheme();
  const dark = themeInfo(theme).dark;
  const menuLayer = useBlockNoteLayer(dark);
  const loaded = useRef(false);
  const [loadingDraft, setLoadingDraft] = useState(!!onDraft);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const editor = useCreateBlockNote({
    // For saved notes, decode below so BlockNote rejecting a block can fall
    // back to Markdown or show Retry rather than throwing during render.
    initialContent: !onLoadError && initialBlocks?.length ? (initialBlocks as PartialBlock[]) : undefined,
    placeholders: { emptyDocument: placeholder, default: "Type '/' for headings, lists, and checklists" },
  });

  // Draft editors remain hidden while importing either representation.
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      let hasBlocks = !!initialBlocks?.length;
      if (onLoadError && initialBlocks != null) {
        try {
          if (!isBlockList(initialBlocks)) throw new Error('Unreadable note blocks');
          if (hasBlocks) editor.replaceBlocks(editor.document, initialBlocks);
        } catch {
          if (!initialMarkdown?.trim()) return onLoadError();
          hasBlocks = false;
        }
      }
      if (!hasBlocks && initialMarkdown?.trim()) {
        try {
          const blocks = await editor.tryParseMarkdownToBlocks(initialMarkdown);
          if (cancelled) return;
          if (!blocks.length && onLoadError) return onLoadError();
          editor.replaceBlocks(editor.document, blocks);
        } catch (error) {
          if (cancelled) return;
          if (onLoadError) return onLoadError();
          console.error('Could not read notes as markdown', error);
        }
      }
      const ready = () => {
        if (cancelled) return;
        loaded.current = true;
        setLoadingDraft(false);
        onReady?.();
      };
      // The draft editor mounts only after replaceBlocks, so the very first
      // visible keystroke counts. Existing onChange callers mount immediately.
      if (onDraft) ready();
      else window.setTimeout(ready, 60);
    };
    void load();
    return () => {
      cancelled = true;
    };
    // Content is loaded once per mount; callers remount to load new content.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor]);

  // Only the original onChange contract uses the previous Markdown as fallback.
  // Drafts must be self-contained, including when a user deletes everything.
  const lastMarkdown = useRef(initialMarkdown ?? '');
  useEffect(() => {
    return editor.onChange(async () => {
      if (!loaded.current || (onDraft && !editable)) return;
      if (onDraft) {
        const json = editor.document;
        const markdown = blocksToMarkdownSafely(editor, json, { source: 'notes-editor' }).then(result => result.markdown);
        onDraft({ json, markdown });
        return;
      }
      if (!onChangeRef.current) return;
      const result = await blocksToMarkdownSafely(editor, editor.document, { source: 'notes-editor', fallbackMarkdown: lastMarkdown.current });
      if (result.ok && result.markdown !== undefined) lastMarkdown.current = result.markdown;
      onChangeRef.current?.({ json: editor.document, markdown: result.markdown ?? lastMarkdown.current });
    });
  }, [editor, onDraft, editable]);

  if (loadingDraft) return <Skeleton className="h-16 w-full" />;
  return (
    <div className={cn('af-notes-editor', className)}>
      <BlockNoteLayerProvider value={menuLayer}>
        <BlockNoteView
          editor={editor}
          editable={editable}
          theme={dark ? 'dark' : 'light'}
          shadCNComponents={blockNoteMenus}
          slashMenu={false}
          emojiPicker={false}
        >
          <EditorSuggestionMenus layer={menuLayer} />
        </BlockNoteView>
      </BlockNoteLayerProvider>
    </div>
  );
}
