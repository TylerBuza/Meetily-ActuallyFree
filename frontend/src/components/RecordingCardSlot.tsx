'use client';

import type { ReactNode } from 'react';

/**
 * Centers the recording bar, and every card that replaces it, in the open
 * area between the rail and the speakers panel, with a small gap so it does
 * not sit on either one. The card itself stays as wide as its contents.
 */
export function RecordingCardSlot({ children }: { children: ReactNode }) {
  return (
    <div className="pointer-events-none fixed bottom-[clamp(1rem,4vh,2.25rem)] left-0 right-0 z-40">
      <div
        className="af-recording-slot flex justify-center"
        style={{
          marginLeft: 'calc(var(--af-sidebar-width, 16rem) + 0.5rem)',
          marginRight: 'calc(var(--af-speakers-width, 0px) + 0.5rem)',
        }}
      >
        <div className="pointer-events-none flex w-full max-w-[42rem] justify-center">
          {children}
        </div>
      </div>
    </div>
  );
}
