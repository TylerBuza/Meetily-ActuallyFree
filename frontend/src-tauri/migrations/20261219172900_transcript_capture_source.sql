-- Only capture and per-track ASR know which audio produced a line. Earlier
-- labels (including You and Guest) could have been edited. Never backfill them.
ALTER TABLE transcripts ADD COLUMN capture_source TEXT
    CHECK (capture_source IN ('mic', 'system'));

-- An explicit reassignment can itself look generated, e.g. "Speaker 2".
ALTER TABLE transcripts ADD COLUMN speaker_edited INTEGER NOT NULL DEFAULT 0
    CHECK (speaker_edited IN (0, 1));
