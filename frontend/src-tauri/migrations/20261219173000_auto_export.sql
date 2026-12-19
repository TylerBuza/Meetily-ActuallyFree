-- A fresh or migrated library has no grant. Only the native picker can supply
-- one; the directory itself lives outside the importable meeting database.
CREATE TABLE auto_export_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    version INTEGER NOT NULL DEFAULT 0,
    grant_id TEXT,
    format TEXT NOT NULL DEFAULT 'markdown',
    pattern TEXT NOT NULL DEFAULT '{date} {time} {title}'
);
INSERT INTO auto_export_settings (id) VALUES (1);

-- One row per participating meeting, never a copy of the transcript. A newer
-- save cancels the outstanding render ticket in the same commit as the edit.
CREATE TABLE auto_export_jobs (
    meeting_id TEXT PRIMARY KEY REFERENCES meetings(id) ON DELETE CASCADE,
    state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'rendering', 'saved', 'failed')),
    ticket TEXT UNIQUE,
    failure TEXT
);
CREATE INDEX auto_export_jobs_state ON auto_export_jobs(state);
-- Both the size check and snapshot read are per meeting. Keep their work
-- proportional to that meeting, including in a long-lived recording library.
CREATE INDEX IF NOT EXISTS idx_transcripts_meeting_id ON transcripts(meeting_id);

-- Keep the first successful name across retitles, pattern changes and retries.
-- Remember ownership separately so disabling can discard every pending job.
CREATE TABLE auto_export_files (
    meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    directory_key TEXT NOT NULL,
    format TEXT NOT NULL,
    filename TEXT NOT NULL,
    digest TEXT NOT NULL,
    PRIMARY KEY (meeting_id, directory_key, format),
    UNIQUE (directory_key, filename COLLATE NOCASE)
);

-- Shared rule for all source tables. Bulk inserts/relabels dirty a meeting
-- once. Derived changes (e.g. startup action extraction and contact merges)
-- can refresh an existing export but must never enroll the user's library.
CREATE VIEW auto_export_changes AS SELECT meeting_id, 0 AS enroll FROM auto_export_jobs;
CREATE TRIGGER auto_export_enqueue INSTEAD OF INSERT ON auto_export_changes
WHEN (SELECT grant_id FROM auto_export_settings WHERE id = 1) IS NOT NULL
 AND (NEW.enroll OR EXISTS (SELECT 1 FROM auto_export_jobs WHERE meeting_id = NEW.meeting_id))
 AND NOT EXISTS (SELECT 1 FROM auto_export_jobs WHERE meeting_id = NEW.meeting_id AND state = 'queued')
BEGIN
    -- Claims are FIFO by rowid. Give a superseded render a new place at the
    -- back so a meeting being edited cannot starve another waiting export.
    -- Receipts belong to the meeting, independent of this queue entry.
    DELETE FROM auto_export_jobs WHERE meeting_id = NEW.meeting_id;
    INSERT INTO auto_export_jobs (meeting_id) VALUES (NEW.meeting_id);
END;

CREATE TRIGGER auto_export_new_meeting AFTER INSERT ON meetings
BEGIN
    INSERT INTO auto_export_changes VALUES (NEW.id, 1);
END;
CREATE TRIGGER auto_export_meeting_edit AFTER UPDATE OF title, created_at ON meetings
WHEN OLD.title IS NOT NEW.title OR OLD.created_at IS NOT NEW.created_at
BEGIN
    INSERT INTO auto_export_changes VALUES (NEW.id, OLD.title IS NOT NEW.title);
END;

-- Stop, import and retranscription all commit a complete set of turns. A
-- rollback (including a failed delete + reinsert) rolls back this signal too.
CREATE TRIGGER auto_export_new_turn AFTER INSERT ON transcripts
BEGIN
    INSERT INTO auto_export_changes VALUES (NEW.meeting_id, 1);
END;
CREATE TRIGGER auto_export_remove_turn AFTER DELETE ON transcripts
-- A successful retranscription may replace old turns with zero new turns.
-- Cascades after a parent deletion have no surviving meeting to export.
WHEN EXISTS (SELECT 1 FROM meetings WHERE id = OLD.meeting_id)
BEGIN
    INSERT INTO auto_export_changes VALUES (OLD.meeting_id, 1);
END;
CREATE TRIGGER auto_export_edit_turn AFTER UPDATE OF transcript, speaker, audio_start_time, audio_end_time, duration ON transcripts
WHEN OLD.transcript IS NOT NEW.transcript OR OLD.speaker IS NOT NEW.speaker
  OR OLD.audio_start_time IS NOT NEW.audio_start_time OR OLD.audio_end_time IS NOT NEW.audio_end_time
  OR OLD.duration IS NOT NEW.duration
BEGIN
    INSERT INTO auto_export_changes VALUES (NEW.meeting_id, OLD.transcript IS NOT NEW.transcript);
END;

CREATE TRIGGER auto_export_new_summary AFTER INSERT ON summary_processes
WHEN lower(NEW.status) = 'completed' OR NEW.user_edited = 1
BEGIN
    INSERT INTO auto_export_changes VALUES (NEW.meeting_id, 1);
END;
CREATE TRIGGER auto_export_summary AFTER UPDATE OF status, result, user_edited ON summary_processes
WHEN lower(NEW.status) NOT IN ('pending', 'processing', 'summarizing')
 AND (NEW.result IS NOT OLD.result OR (lower(NEW.status) = 'completed' AND lower(OLD.status) <> 'completed'))
BEGIN
    INSERT INTO auto_export_changes VALUES (
        NEW.meeting_id,
        (lower(NEW.status) = 'completed' AND lower(OLD.status) <> 'completed')
        OR (NEW.user_edited = 1 AND lower(OLD.status) NOT IN ('pending', 'processing', 'summarizing'))
    );
END;

-- Legacy connections may have FK enforcement off. Never delete the user's
-- external document, even if Meetily wrote it.
CREATE TRIGGER auto_export_delete AFTER DELETE ON meetings
BEGIN
    DELETE FROM auto_export_jobs WHERE meeting_id = OLD.id;
    DELETE FROM auto_export_files WHERE meeting_id = OLD.id;
END;
