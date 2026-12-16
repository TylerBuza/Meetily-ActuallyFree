import type { Block } from '@blocknote/core';
import { blocksToMarkdown } from '@/lib/summary-markdown';

// Use only this revision's blocks if conversion fails or Stop beats it.
// A nontext block is still content; only empty paragraphs are a clear.
export function noteSnapshot(json: Block[], converted?: string) {
  const markdown = converted?.trim() ? converted : blocksToMarkdown(json);
  const empty = !markdown.trim() && json.every(block =>
    block.type === 'paragraph' && !block.children.length &&
    block.content.every(part => part.type === 'text' && !part.text.trim()));
  return { markdown: markdown.trim() ? markdown : null, json: empty ? null : json };
}
