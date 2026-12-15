-- A timeout can be saved before any provider is configured. No row means
-- five minutes; only an explicit No timeout selection stores NULL.
CREATE TABLE summary_preferences (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    timeout_minutes INTEGER CHECK (
        timeout_minutes IS NULL OR
        (typeof(timeout_minutes) = 'integer' AND timeout_minutes BETWEEN 1 AND 1440)
    )
);

-- Older results have no run ID. A pending row without a live owner is
-- interrupted, never permission to stop a subsequent run for this meeting.
ALTER TABLE summary_processes ADD COLUMN process_id TEXT;
