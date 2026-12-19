import type { KeyboardEvent } from 'react';

/** An input method owns Enter, Escape and navigation while picking a candidate.
 * WebKit can clear isComposing before the final keydown but still report 229. */
export function isComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}
