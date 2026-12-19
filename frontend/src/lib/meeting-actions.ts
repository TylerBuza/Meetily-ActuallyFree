/**
 * Meeting operations shared by the sidebar, the library, and the meeting
 * page, so each behaves (and reports) the same way everywhere.
 */
import { invoke } from '@tauri-apps/api/core';
import { toast } from 'sonner';
import { tNow } from '@/i18n/translate';
import Analytics from '@/lib/analytics';
import { discardFailedLiveNotes } from '@/lib/live-session';
import { announceChange, setMeetingsGroup } from '@/lib/workspace-api';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function renameMeeting(meetingId: string, title: string): Promise<boolean> {
  const next = title.trim();
  if (!next) {
    toast.error(tNow('feedback.meetingNeedsTitle'));
    return false;
  }
  try {
    await invoke('api_save_meeting_title', { meetingId, title: next });
    announceChange('meetings', { meetingId });
    return true;
  } catch (error) {
    toast.error(tNow('feedback.couldNotRenameMeeting'), { description: message(error) });
    return false;
  }
}

export async function moveMeetingsToGroup(
  meetingIds: string[],
  groupId: string | null,
  groupName?: string,
): Promise<boolean> {
  if (meetingIds.length === 0) return false;
  try {
    await setMeetingsGroup(meetingIds, groupId);
    announceChange('meetings', { meetingIds });
    announceChange('groups');
    const count = meetingIds.length;
    if (!groupId) {
      toast.success(tNow(count === 1 ? 'feedback.singleMeetingRemovedFromGroup' : 'feedback.meetingsRemovedFromGroup', { count }));
    } else if (groupName != null) {
      toast.success(tNow(count === 1 ? 'feedback.singleMeetingMovedToGroup' : 'feedback.meetingsMovedToGroup', { count, group: groupName }));
    } else {
      toast.success(tNow(count === 1 ? 'feedback.singleMeetingMovedToGroupDefault' : 'feedback.meetingsMovedToGroupDefault', { count }));
    }
    return true;
  } catch (error) {
    toast.error(tNow('feedback.couldNotMoveMeetings'), { description: message(error) });
    return false;
  }
}

export async function deleteMeetings(meetingIds: string[]): Promise<string[]> {
  const deleted: string[] = [];
  for (const meetingId of meetingIds) {
    try {
      await invoke('api_delete_meeting', { meetingId });
      deleted.push(meetingId);
      // Retire writers on each native acknowledgement, before navigation or
      // the next delete in a batch. A failed delete still owns its draft.
      announceChange('notes', { deletedMeetingId: meetingId });
      discardFailedLiveNotes(meetingId);
      void Analytics.trackMeetingDeleted(meetingId);
    } catch (error) {
      console.error('Failed to delete meeting', meetingId, error);
    }
  }
  if (deleted.length > 0) {
    announceChange('meetings', { meetingIds: deleted });
    announceChange('groups');
    announceChange('actions');
    toast.success(tNow(deleted.length === 1 ? 'feedback.meetingDeleted' : 'feedback.meetingsDeleted', { count: deleted.length }));
  }
  if (deleted.length < meetingIds.length) {
    const failed = meetingIds.length - deleted.length;
    toast.error(tNow(failed === 1 ? 'feedback.couldNotDeleteMeeting' : 'feedback.couldNotDeleteMeetings', { count: failed }));
  }
  return deleted;
}
