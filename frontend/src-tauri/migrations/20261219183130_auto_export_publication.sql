-- The destination can be offline for longer than SQLite's busy timeout.
-- Keep proof of both possible files across a rename, without keeping a
-- transaction open. An empty confirmed digest means this is the first write.
ALTER TABLE auto_export_files ADD COLUMN pending_digest TEXT;
