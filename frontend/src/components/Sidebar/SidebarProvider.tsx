'use client';

import React, { createContext, useContext, useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import Analytics from '@/lib/analytics';
import { cancelRecordingLaunch } from '@/lib/recording-launch';
import { invoke } from '@tauri-apps/api/core';
import { useRecordingState } from '@/contexts/RecordingStateContext';
import { displayedSidebarWidth, previewSidebarWidth, SIDEBAR_DEFAULT, SIDEBAR_MIN, snapSidebarWidth, windowWidthForRail } from '@/hooks/useCompactChrome';
import { onWorkspaceChange } from '@/lib/workspace-api';

export interface CurrentMeeting {
  id: string;
  title: string;
  created_at?: string;
  /** Approx length in seconds (from transcript timings). */
  duration_seconds?: number;
  group_id?: string | null;
}

interface SidebarContextType {
  currentMeeting: CurrentMeeting | null;
  setCurrentMeeting: React.Dispatch<React.SetStateAction<CurrentMeeting | null>>;
  meetings: CurrentMeeting[];
  meetingsStatus: 'loading' | 'ready' | 'error';
  setMeetings: (meetings: CurrentMeeting[]) => void;
  isMeetingActive: boolean;
  setIsMeetingActive: (active: boolean) => void;
  handleRecordingToggle: () => void;
  setServerAddress: (address: string) => void;
  serverAddress: string;
  transcriptServerAddress: string;
  setTranscriptServerAddress: (address: string) => void;
  refetchMeetings: () => Promise<void>;
}

const SidebarContext = createContext<SidebarContextType | null>(null);

// Native refreshes return new objects for every row, including after renaming
// just one meeting. Reuse unchanged rows so both lists can skip rendering them.
function reconcileMeetings(previous: CurrentMeeting[], next: CurrentMeeting[]) {
  const byId = new Map(previous.map(item => [item.id, item]));
  const rows = next.map(item => {
    const old = byId.get(item.id);
    return old && old.title === item.title && old.created_at === item.created_at &&
      old.duration_seconds === item.duration_seconds && old.group_id === item.group_id ? old : item;
  });
  return rows.length === previous.length && rows.every((item, i) => item === previous[i]) ? previous : rows;
}

async function growWindowWidth(width: number) {
  try {
    const { getCurrentWindow, LogicalSize } = await import('@tauri-apps/api/window');
    const win = getCurrentWindow();
    const factor = await win.scaleFactor();
    const size = (await win.innerSize()).toLogical(factor);
    if (size.width >= width) return;
    await win.setSize(new LogicalSize(width, size.height));
  } catch {
    // Browser preview, or the desktop window is not available yet.
  }
}

export const useSidebar = () => {
  const context = useContext(SidebarContext);
  if (!context) {
    throw new Error('useSidebar must be used within a SidebarProvider');
  }
  return context;
};

export function SidebarProvider({ children }: { children: React.ReactNode }) {
  const [currentMeeting, setCurrentMeeting] = useState<CurrentMeeting | null>({ id: 'intro-call', title: '+ New Call' });
  const [meetings, setMeetings] = useState<CurrentMeeting[]>([]);
  const [meetingsStatus, setMeetingsStatus] = useState<SidebarContextType['meetingsStatus']>('loading');
  const latestFetch = useRef(0);
  const [isMeetingActive, setIsMeetingActive] = useState(false);
  const [serverAddress, setServerAddress] = useState('');
  const [transcriptServerAddress, setTranscriptServerAddress] = useState('');

  // Use recording state from RecordingStateContext (single source of truth)
  const { isRecording, cancelPreflight } = useRecordingState();

  const pathname = usePathname();
  const router = useRouter();

  const fetchMeetings = useCallback(async () => {
    if (!serverAddress) return;
    // Workspace events can overlap the first load. An older response must
    // never undo a newer rename, group move or deletion.
    const request = ++latestFetch.current;
    setMeetingsStatus(status => status === 'error' ? 'loading' : status);
    try {
      const data = await invoke<Array<CurrentMeeting & { createdAt?: string; updated_at?: string }>>('api_get_meetings');
      if (latestFetch.current !== request) return;
      const rows = data.map(meeting => ({
        id: meeting.id,
        title: meeting.title,
        created_at: meeting.created_at ?? meeting.createdAt ?? meeting.updated_at,
        duration_seconds: meeting.duration_seconds,
        group_id: meeting.group_id ?? null,
      }));
      setMeetings(previous => reconcileMeetings(previous, rows));
      setMeetingsStatus('ready');
      Analytics.trackBackendConnection(true);
    } catch (error) {
      if (latestFetch.current !== request) return;
      console.error('Error fetching meetings:', error);
      setMeetings([]);
      setMeetingsStatus('error');
      Analytics.trackBackendConnection(false, error instanceof Error ? error.message : 'Unknown error');
    }
  }, [serverAddress]);

  useEffect(() => {
    void fetchMeetings();
    return () => { latestFetch.current++; };
  }, [fetchMeetings]);

  // Renames, group moves and deletes made anywhere refresh the list.
  useEffect(() => onWorkspaceChange(['meetings'], () => void fetchMeetings()), [fetchMeetings]);

  // The open meeting refreshes its own header and sidebar together. Away
  // from that page a native run can still commit a generated title.
  useEffect(() => {
    if (!serverAddress) return;
    let disposed = false;
    const listener = import('@tauri-apps/api/event').then(({ listen }) =>
      listen<{ meetingId: string; stage: string }>('summary-progress', ({ payload }) => {
        if (disposed || payload.stage !== 'completed') return;
        const { pathname, search } = window.location;
        if (pathname.startsWith('/meeting-details') && new URLSearchParams(search).get('id') === payload.meetingId) return;
        void fetchMeetings();
      })
    ).catch((error) => console.warn('Summary title listener unavailable:', error));
    return () => {
      disposed = true;
      void listener.then((unlisten) => unlisten?.());
    };
  }, [serverAddress, fetchMeetings]);

  useEffect(() => {
    const fetchSettings = async () => {
      setServerAddress('http://localhost:5167');
      setTranscriptServerAddress('http://127.0.0.1:8178/stream');
    };
    fetchSettings();
  }, []);

  useEffect(() => {
    if (pathname === '/') setCurrentMeeting({ id: 'intro-call', title: '+ New Call' });
  }, [pathname]);

  // Only open the ready screen. The user must still press Record to start.
  const handleRecordingToggle = useCallback(() => {
    if (isRecording) return;
    cancelRecordingLaunch();
    cancelPreflight();
    if (pathname !== '/') router.push('/');
    Analytics.trackButtonClick('new_recording_ready', 'sidebar');
  }, [isRecording, cancelPreflight, pathname, router]);

  // The recording context refreshes every 500 ms. Duration changes belong
  // to the clocks, not every page that reads the saved meeting list.
  const value = useMemo<SidebarContextType>(() => ({
    currentMeeting,
    setCurrentMeeting,
    meetings,
    meetingsStatus,
    setMeetings,
    isMeetingActive,
    setIsMeetingActive,
    handleRecordingToggle,
    setServerAddress,
    serverAddress,
    transcriptServerAddress,
    setTranscriptServerAddress,
    refetchMeetings: fetchMeetings,
  }), [currentMeeting, meetings, meetingsStatus, isMeetingActive, handleRecordingToggle, serverAddress, transcriptServerAddress, fetchMeetings]);

  return <SidebarContext.Provider value={value}>{children}</SidebarContext.Provider>;
}

// Only the rail needs its numeric width. The workspace and recorder follow
// the CSS variable without broadcasting every pointer move through context.
export function useSidebarSize() {
  const [preferredWidth, setPreferredWidth] = useState(SIDEBAR_DEFAULT);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const lastOpenWidthRef = useRef(SIDEBAR_DEFAULT);
  const [windowWidth, setWindowWidth] = useState(() => typeof window === 'undefined' ? 1600 : window.innerWidth);
  const sidebarWidth = dragWidth ?? displayedSidebarWidth(preferredWidth, windowWidth);
  const isCollapsed = sidebarWidth <= SIDEBAR_MIN + 8;

  const setSidebarWidth = (width: number, origin?: number) => {
    setDragWidth(null);
    setPreferredWidth(snapSidebarWidth(width, windowWidth, origin));
  };

  const previewSidebar = (width: number) => {
    setDragWidth(previewSidebarWidth(width, windowWidth));
  };

  const toggleRail = useCallback(() => {
    setDragWidth(null);
    if (sidebarWidth <= SIDEBAR_MIN + 8) {
      const restore = Math.max(SIDEBAR_DEFAULT, lastOpenWidthRef.current);
      const needed = windowWidthForRail(restore);
      if (windowWidth < needed) {
        setWindowWidth(needed);
        void growWindowWidth(needed);
      }
      setPreferredWidth(snapSidebarWidth(restore, Math.max(windowWidth, needed), SIDEBAR_MIN));
      return;
    }
    lastOpenWidthRef.current = Math.max(SIDEBAR_DEFAULT, sidebarWidth);
    setPreferredWidth(SIDEBAR_MIN);
  }, [sidebarWidth, windowWidth]);

  useEffect(() => {
    const read = () => setWindowWidth(window.innerWidth);
    read();
    window.addEventListener('resize', read);
    return () => window.removeEventListener('resize', read);
  }, []);

  useEffect(() => {
    if (dragWidth == null && sidebarWidth >= SIDEBAR_DEFAULT) {
      lastOpenWidthRef.current = sidebarWidth;
    }
  }, [dragWidth, sidebarWidth]);

  // The rail and pane must see the same width before the browser paints.
  React.useLayoutEffect(() => {
    document.documentElement.style.setProperty('--af-sidebar-width', `${sidebarWidth}px`);
    return () => {
      document.documentElement.style.removeProperty('--af-sidebar-width');
    };
  }, [sidebarWidth]);

  return { isCollapsed, sidebarWidth, setSidebarWidth, toggleRail, previewSidebar };
}
