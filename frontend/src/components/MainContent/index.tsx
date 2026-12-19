'use client';

import React from 'react';
import { useCustomChrome } from '@/hooks/useCustomChrome';
import { RecordingPill } from '@/components/recording/RecordingPill';

interface MainContentProps {
  children: React.ReactNode;
}

const MainContent: React.FC<MainContentProps> = ({ children }) => {
  const customChrome = useCustomChrome();

  return (
    // min-w-0 is required: flex items default to min-width:auto and will not
    // shrink below their content, which clipped Settings (and other pages)
    // when the window was narrower than sidebar + content.
    <main
      className="af-workspace relative z-30 flex h-screen min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-af-panel"
      style={{ marginLeft: 'var(--af-sidebar-width, 16rem)' }}
    >
      {/* The app's own title strip on Windows: drag to move, double-click to
          maximize. The window buttons sit over its right end. */}
      {customChrome && <div data-tauri-drag-region aria-hidden className="h-[var(--af-chrome-h)] shrink-0" />}
      {/* Reserve space outside the scroll area: the recording actions must
          never sit over the current page's Export or Import controls. */}
      <RecordingPill />
      <div className="min-h-0 min-w-0 flex-1 overflow-hidden [container:workspace/inline-size]">
        {children}
      </div>
    </main>
  );
};

export default MainContent;
