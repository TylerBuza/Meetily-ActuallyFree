import type { KeyboardEvent as ReactKeyboardEvent } from 'react';

/** An input method owns Enter, Escape and navigation while picking a candidate.
 * WebKit can clear isComposing before the final keydown but still report 229. */
export function isComposing(event: ReactKeyboardEvent | KeyboardEvent): boolean {
  const native = 'nativeEvent' in event ? event.nativeEvent : event;
  return native.isComposing || event.keyCode === 229;
}
