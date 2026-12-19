use crate::api::{MeetingDetails, MeetingTranscript};
use crate::database::models::{MeetingModel, SpeakerLabelCount, Transcript};
use crate::database::repositories::transcript::timestamp_from_offset;
use chrono::{DateTime, Utc};
use sqlx::{Connection, Error as SqlxError, SqliteConnection, SqlitePool};
use tracing::{error, info};

pub struct MeetingsRepository;

// Full and paginated reads must expose the same provenance and edit state.
impl From<Transcript> for MeetingTranscript {
    fn from(row: Transcript) -> Self {
        Self {
            id: row.id,
            text: row.transcript,
            timestamp: row.timestamp,
            audio_start_time: row.audio_start_time,
            audio_end_time: row.audio_end_time,
            duration: row.duration,
            speaker: row.speaker,
            capture_source: row.capture_source,
            speaker_edited: row.speaker_edited,
        }
    }
}

#[derive(sqlx::FromRow)]
pub struct DeletedMeeting {
    pub summary_process_id: Option<String>,
}

impl MeetingsRepository {
    pub async fn get_meetings(pool: &SqlitePool) -> Result<Vec<MeetingModel>, sqlx::Error> {
        let meetings = sqlx::query_as::<_, MeetingModel>(
            "SELECT id, title, created_at, updated_at, folder_path
             FROM meetings
             ORDER BY created_at DESC",
        )
        .fetch_all(pool)
        .await?;
        Ok(meetings)
    }

    pub async fn delete_meeting(
        pool: &SqlitePool,
        meeting_id: &str,
    ) -> Result<Option<DeletedMeeting>, SqlxError> {
        if meeting_id.trim().is_empty() {
            return Err(SqlxError::Protocol(
                "meeting_id cannot be empty".to_string(),
            ));
        }

        let mut transaction = pool.begin_with("BEGIN IMMEDIATE").await?;
        let deleted = delete_meeting_with_transaction(&mut transaction, meeting_id).await?;
        if deleted.is_some() {
            transaction.commit().await?;
            info!("Successfully deleted meeting {} and all associated data", meeting_id);
        } else {
            transaction.rollback().await?;
        }
        Ok(deleted)
    }

    pub async fn get_meeting(
        pool: &SqlitePool,
        meeting_id: &str,
    ) -> Result<Option<MeetingDetails>, SqlxError> {
        if meeting_id.trim().is_empty() {
            return Err(SqlxError::Protocol(
                "meeting_id cannot be empty".to_string(),
            ));
        }

        let mut conn = pool.acquire().await?;
        let mut transaction = conn.begin().await?;

        // Get meeting details
        let meeting: Option<MeetingModel> =
            sqlx::query_as("SELECT id, title, created_at, updated_at, folder_path FROM meetings WHERE id = ?")
                .bind(meeting_id)
                .fetch_optional(&mut *transaction)
                .await?;

        if meeting.is_none() {
            transaction.rollback().await?;
            return Err(SqlxError::RowNotFound);
        }

        if let Some(meeting) = meeting {
            // Get all transcripts for this meeting
            let transcripts =
                sqlx::query_as::<_, Transcript>(
                    "SELECT * FROM transcripts WHERE meeting_id = ? ORDER BY audio_start_time, rowid",
                )
                    .bind(meeting_id)
                    .fetch_all(&mut *transaction)
                    .await?;

            transaction.commit().await?;

            // Convert Transcript to MeetingTranscript
            let meeting_transcripts = transcripts
                .into_iter()
                .map(MeetingTranscript::from)
                .collect::<Vec<_>>();

            Ok(Some(MeetingDetails {
                id: meeting.id,
                title: meeting.title,
                created_at: meeting.created_at.0.to_rfc3339(),
                updated_at: meeting.updated_at.0.to_rfc3339(),
                transcripts: meeting_transcripts,
            }))
        } else {
            transaction.rollback().await?;
            Ok(None)
        }
    }

    /// Get meeting metadata without transcripts (for pagination)
    pub async fn get_meeting_metadata(
        pool: &SqlitePool,
        meeting_id: &str,
    ) -> Result<Option<MeetingModel>, SqlxError> {
        if meeting_id.trim().is_empty() {
            return Err(SqlxError::Protocol(
                "meeting_id cannot be empty".to_string(),
            ));
        }

        let meeting: Option<MeetingModel> =
            sqlx::query_as("SELECT id, title, created_at, updated_at, folder_path FROM meetings WHERE id = ?")
                .bind(meeting_id)
                .fetch_optional(pool)
                .await?;

        Ok(meeting)
    }

    /// Roster input is meeting-wide; never fetch transcript text just to count people.
    pub async fn speaker_label_counts(pool: &SqlitePool, meeting_id: &str) -> Result<Vec<SpeakerLabelCount>, SqlxError> {
        sqlx::query_as(
            "SELECT speaker AS label, COUNT(*) AS count FROM transcripts
             WHERE meeting_id = ? AND speaker IS NOT NULL AND TRIM(speaker) <> ''
             GROUP BY speaker ORDER BY MIN(COALESCE(audio_start_time, 0)), speaker",
        )
        .bind(meeting_id)
        .fetch_all(pool)
        .await
    }

    /// Get meeting transcripts with pagination support
    pub async fn get_meeting_transcripts_paginated(
        pool: &SqlitePool,
        meeting_id: &str,
        limit: i64,
        offset: i64,
        speaker_labels: Option<&[String]>,
    ) -> Result<(Vec<Transcript>, i64), SqlxError> {
        if meeting_id.trim().is_empty() {
            return Err(SqlxError::Protocol(
                "meeting_id cannot be empty".to_string(),
            ));
        }

        // The roster resolves components to exact stored labels, including overlaps.
        // NULL means all lines; an empty list must never expose the full transcript.
        let labels = speaker_labels.map(|values| serde_json::json!(values).to_string());
        let selection = "FROM transcripts WHERE meeting_id = ?1
            AND (?2 IS NULL OR speaker IN (SELECT value FROM json_each(?2)))";
        let mut tx = pool.begin().await?;
        let total = sqlx::query_scalar(&format!("SELECT COUNT(*) {selection}"))
            .bind(meeting_id)
            .bind(labels.as_deref())
            .fetch_one(&mut *tx)
            .await?;
        // transcripts.id is a random TEXT key. For untimed or simultaneous
        // rows, retain SQLite's insertion order across normal and review pages.
        let transcripts = sqlx::query_as(&format!(
            "SELECT * {selection} ORDER BY audio_start_time, rowid LIMIT ?3 OFFSET ?4"
        ))
            .bind(meeting_id)
            .bind(labels.as_deref())
            .bind(limit)
            .bind(offset)
            .fetch_all(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok((transcripts, total))
    }

    pub async fn repair_recording_start(
        pool: &SqlitePool,
        meeting_id: &str,
        recording_started_at: DateTime<Utc>,
    ) -> Result<(), SqlxError> {
        let mut transaction = pool.begin().await?;
        sqlx::query("UPDATE meetings SET created_at = ? WHERE id = ?")
            .bind(recording_started_at)
            .bind(meeting_id)
            .execute(&mut *transaction)
            .await?;

        let transcript_offsets = sqlx::query_as::<_, (String, f64)>(
            "SELECT id, audio_start_time FROM transcripts
             WHERE meeting_id = ? AND audio_start_time IS NOT NULL",
        )
        .bind(meeting_id)
        .fetch_all(&mut *transaction)
        .await?;

        for (transcript_id, offset) in transcript_offsets {
            let timestamp = match timestamp_from_offset(recording_started_at, offset) {
                Ok(timestamp) => timestamp,
                Err(error) => {
                    error!(
                        "Skipping invalid audio offset while repairing transcript {}: {}",
                        transcript_id, error
                    );
                    continue;
                }
            };
            sqlx::query("UPDATE transcripts SET timestamp = ? WHERE id = ?")
                .bind(timestamp)
                .bind(transcript_id)
                .execute(&mut *transaction)
                .await?;
        }

        transaction.commit().await
    }

    pub async fn update_meeting_title(
        pool: &SqlitePool,
        meeting_id: &str,
        new_title: &str,
    ) -> Result<bool, SqlxError> {
        if meeting_id.trim().is_empty() {
            return Err(SqlxError::Protocol(
                "meeting_id cannot be empty".to_string(),
            ));
        }

        let mut conn = pool.acquire().await?;
        let mut transaction = conn.begin().await?;

        let now = Utc::now().naive_utc();

        let rows_affected = sqlx::query(
            "UPDATE meetings
             SET title = ?, title_is_manual = 1, updated_at = ?
             WHERE id = ?",
        )
                .bind(new_title)
                .bind(now)
                .bind(meeting_id)
                .execute(&mut *transaction)
                .await?;
        if rows_affected.rows_affected() == 0 {
            transaction.rollback().await?;
            return Ok(false);
        }
        sqlx::query("UPDATE transcript_chunks SET meeting_name = ? WHERE meeting_id = ?")
            .bind(new_title)
            .bind(meeting_id)
            .execute(&mut *transaction)
            .await?;

        transaction.commit().await?;
        Ok(true)
    }
}

impl MeetingsRepository {
    /// Generated titles never acquire ownership of a manual title. The SQL
    /// predicate, rather than an earlier read, arbitrates concurrent renames.
    pub async fn update_generated_meeting_title(
        transaction: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
        meeting_id: &str,
        new_title: &str,
    ) -> Result<bool, SqlxError> {
        if new_title.trim().is_empty() { return Ok(false); }
        let updated = sqlx::query(
            "UPDATE meetings SET title = ?, updated_at = ? WHERE id = ? AND title_is_manual = 0",
        )
        .bind(new_title.trim())
        .bind(Utc::now())
        .bind(meeting_id)
        .execute(&mut **transaction)
        .await?;
        if updated.rows_affected() == 0 {
            return Ok(false);
        }
        // Keep the legacy chunk display name synchronized in the same commit.
        // Recording folder paths, transcript text and timing are not renamed.
        sqlx::query("UPDATE transcript_chunks SET meeting_name = ? WHERE meeting_id = ?")
            .bind(new_title.trim()).bind(meeting_id)
            .execute(&mut **transaction).await?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::sqlite::SqlitePoolOptions;

    async fn test_pool() -> SqlitePool {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::query(
            "CREATE TABLE meetings (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                folder_path TEXT,
                title_is_manual INTEGER NOT NULL DEFAULT 1
            )",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "CREATE TABLE transcript_chunks (
                meeting_id TEXT NOT NULL,
                meeting_name TEXT
            )",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "CREATE TABLE transcripts (
                id TEXT PRIMARY KEY,
                meeting_id TEXT NOT NULL,
                transcript TEXT NOT NULL,
                timestamp TEXT NOT NULL,
                summary TEXT,
                action_items TEXT,
                key_points TEXT,
                audio_start_time REAL,
                audio_end_time REAL,
                duration REAL,
                speaker TEXT,
                capture_source TEXT,
                speaker_edited INTEGER NOT NULL DEFAULT 0
            )",
        )
        .execute(&pool)
        .await
        .unwrap();
        pool
    }

    async fn insert_meeting(pool: &SqlitePool, manual: bool) {
        sqlx::query(
            "INSERT INTO meetings
             (id, title, created_at, updated_at, title_is_manual)
             VALUES ('meeting-1', 'Original', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ?)",
        )
        .bind(manual)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO transcript_chunks (meeting_id, meeting_name)
             VALUES ('meeting-1', 'Original')",
        )
        .execute(pool)
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn speaker_pages_filter_before_paging() {
        let pool = test_pool().await;
        sqlx::query(
            "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<201)
             INSERT INTO transcripts(id,meeting_id,transcript,timestamp,audio_start_time,audio_end_time,speaker)
             SELECT printf('%03d',i), 'm', 'original', 'wall', 1.25, 2.75,
                CASE WHEN i<=100 THEN 'Speaker 20' WHEN i=201 THEN 'C++ + Speaker 2'
                 ELSE 'Speaker 2' END FROM n ORDER BY i",
        ).execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO transcripts(id,meeting_id,transcript,timestamp,speaker)
                     VALUES ('other','other','','','Speaker 2')")
            .execute(&pool).await.unwrap();
        let labels = ["Speaker 2".to_string(), "C++ + Speaker 2".to_string()];
        let page = |offset, filter| MeetingsRepository::get_meeting_transcripts_paginated(
            &pool, "m", 100, offset, filter,
        );
        let (first, total) = page(0, Some(&labels)).await.unwrap();
        assert_eq!((total, first.len()), (101, 100));
        assert_eq!(first[0].id, "101");
        assert_eq!(first[99].id, "200");
        let (last, total) = page(100, Some(&labels)).await.unwrap();
        assert_eq!((total, last.len()), (101, 1));
        let row = &last[0];
        assert_eq!(row.id, "201");
        assert_eq!(row.speaker.as_deref(), Some("C++ + Speaker 2"));
        assert_eq!(row.transcript, "original");
        assert_eq!(row.timestamp, "wall");
        assert_eq!((row.audio_start_time, row.audio_end_time), (Some(1.25), Some(2.75)));
        assert_eq!(page(0, Some(&[])).await.unwrap().1, 0);
        assert_eq!(page(0, None).await.unwrap().1, 201);
    }

    #[tokio::test]
    async fn transcript_pages_keep_insertion_order_for_missing_and_equal_times() {
        let pool = test_pool().await;
        let rows = [
            ("ee151111-c7d5-4a45-9885-15aea9de23e5", Some(4.0), "Bob + alice"),
            ("fbded00b-9a89-4a2a-9829-b93066548fc4", None, "Alice"),
            ("00afb414-3500-4294-890b-d8ed40f18418", None, "Bob"),
            ("a076b438-2e2e-49bc-a4df-8001f4784403", None, "Bob + alice"),
            ("12b99e76-36ab-4b94-a360-385711b5cc75", Some(4.0), "Alice"),
        ];
        for (id, time, label) in rows {
            sqlx::query("INSERT INTO transcripts(id,meeting_id,transcript,timestamp,audio_start_time,speaker)
                         VALUES (?, 'm', ?, 'wall', ?, ?)")
                .bind(id).bind(id).bind(time).bind(label).execute(&pool).await.unwrap();
        }
        let labels = ["Alice".to_string(), "Bob + alice".to_string()];
        for (filter, order) in [
            (None, vec![1usize, 2, 3, 0, 4]),
            (Some(labels.as_slice()), vec![1usize, 3, 0, 4]),
        ] {
            for size in [1, 2, 100] {
                let mut ids = vec![];
                for offset in (0..order.len()).step_by(size) {
                    let (page, total) = MeetingsRepository::get_meeting_transcripts_paginated(
                        &pool, "m", size as i64, offset as i64, filter,
                    ).await.unwrap();
                    assert_eq!(total as usize, order.len());
                    ids.extend(page.into_iter().map(|row| row.id));
                }
                assert_eq!(ids, order.iter().map(|&i| rows[i].0).collect::<Vec<_>>());
            }
        }
    }

    #[tokio::test]
    async fn speaker_counts_cover_unloaded_pages_and_refresh_after_relabeling() {
        let pool = test_pool().await;
        sqlx::query(
            "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<101)
             INSERT INTO transcripts(id,meeting_id,transcript,timestamp,audio_start_time,speaker)
             SELECT CAST(i AS TEXT), 'm', '', '', i, CASE WHEN i<=100 THEN 'Speaker 1'
             ELSE 'Speaker 1 + Speaker 2' END FROM n",
        ).execute(&pool).await.unwrap();
        sqlx::query(
            "INSERT INTO transcripts(id,meeting_id,transcript,timestamp,speaker) VALUES
             ('other','other','','','Speaker 9'), ('blank','m','','',' '), ('null','m','','',NULL)",
        ).execute(&pool).await.unwrap();

        let counts = MeetingsRepository::speaker_label_counts(&pool, "m").await.unwrap();
        assert_eq!(counts.iter().map(|s| (s.label.as_str(), s.count)).collect::<Vec<_>>(),
                   [("Speaker 1", 100), ("Speaker 1 + Speaker 2", 1)]);
        sqlx::query("UPDATE transcripts SET speaker='Speaker 1' WHERE id='101'")
            .execute(&pool).await.unwrap();
        let refreshed = MeetingsRepository::speaker_label_counts(&pool, "m").await.unwrap();
        assert_eq!(refreshed.len(), 1);
        assert_eq!((refreshed[0].label.as_str(), refreshed[0].count), ("Speaker 1", 101));
    }

    async fn apply_generated_title(pool: &SqlitePool, title: &str) -> bool {
        let mut tx = pool.begin().await.unwrap();
        let applied = MeetingsRepository::update_generated_meeting_title(&mut tx, "meeting-1", title)
            .await.unwrap();
        tx.commit().await.unwrap();
        applied
    }

    #[tokio::test]
    async fn generated_title_updates_automatic_names_but_manual_renames_win() {
        let pool = test_pool().await;
        insert_meeting(&pool, false).await;
        assert!(apply_generated_title(&pool, "Budget Review").await);
        let row: (String, bool, String) = sqlx::query_as(
            "SELECT m.title, m.title_is_manual, c.meeting_name FROM meetings m JOIN transcript_chunks c ON c.meeting_id=m.id WHERE m.id='meeting-1'",
        ).fetch_one(&pool).await.unwrap();
        assert_eq!(row, ("Budget Review".into(), false, "Budget Review".into()));
        assert!(MeetingsRepository::update_meeting_title(&pool, "meeting-1", "My title").await.unwrap());
        assert!(!apply_generated_title(&pool, "Later summary").await);
        let row: (String, String) = sqlx::query_as(
            "SELECT m.title, c.meeting_name FROM meetings m JOIN transcript_chunks c ON c.meeting_id=m.id WHERE m.id='meeting-1'",
        ).fetch_one(&pool).await.unwrap();
        assert_eq!(row, ("My title".into(), "My title".into()));
    }

    #[tokio::test]
    async fn generated_title_preserves_existing_manual_names() {
        let pool = test_pool().await;
        insert_meeting(&pool, true).await;
        assert!(!apply_generated_title(&pool, "Generated").await);
        let title: String = sqlx::query_scalar("SELECT title FROM meetings WHERE id='meeting-1'").fetch_one(&pool).await.unwrap();
        assert_eq!(title, "Original");
    }

    #[tokio::test]
    async fn repairing_recording_start_reanchors_transcript_timestamps() {
        let pool = test_pool().await;
        insert_meeting(&pool, false).await;
        sqlx::query(
            "INSERT INTO transcripts
             (id, meeting_id, transcript, timestamp, audio_start_time)
             VALUES ('transcript-1', 'meeting-1', 'hello', '2026-08-30T12:00:00Z', 14.97),
                    ('transcript-2', 'meeting-1', 'fallback', '2026-08-30T12:00:01Z', NULL)",
        )
        .execute(&pool)
        .await
        .unwrap();

        let recording_start = DateTime::parse_from_rfc3339("2026-08-30T23:59:50Z")
            .unwrap()
            .with_timezone(&Utc);
        MeetingsRepository::repair_recording_start(&pool, "meeting-1", recording_start)
            .await
            .unwrap();

        let created_at: String =
            sqlx::query_scalar("SELECT created_at FROM meetings WHERE id = 'meeting-1'")
                .fetch_one(&pool)
                .await
                .unwrap();
        let timestamps: Vec<String> = sqlx::query_scalar(
            "SELECT timestamp FROM transcripts WHERE meeting_id = 'meeting-1' ORDER BY id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert!(created_at.starts_with("2026-08-30T23:59:50"));
        assert_eq!(timestamps[0], "2026-08-31T00:00:04.970Z");
        assert_eq!(timestamps[1], "2026-08-30T12:00:01Z");
    }

    #[tokio::test]
    async fn title_provenance_migration_only_marks_recognizable_defaults_automatic() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::raw_sql(
            "CREATE TABLE meetings (id TEXT PRIMARY KEY, title TEXT NOT NULL); \
             INSERT INTO meetings (id, title) VALUES \
                ('generated', 'Meeting 30_08_26_12_34_56'), \
                ('legacy-generated', 'Meeting 2026-08-30_12-34-56'), \
                ('manual', 'Quarterly Review');",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::raw_sql(include_str!(
            "../../../migrations/20260830000000_add_title_provenance.sql"
        ))
        .execute(&pool)
        .await
        .unwrap();

        let rows: Vec<(String, bool)> = sqlx::query_as(
            "SELECT id, title_is_manual FROM meetings ORDER BY id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            rows,
            vec![
                ("generated".to_string(), false),
                ("legacy-generated".to_string(), false),
                ("manual".to_string(), true),
            ]
        );
    }

    #[tokio::test]
    async fn manual_title_marks_the_meeting_manual() {
        let pool = test_pool().await;
        insert_meeting(&pool, false).await;

        assert!(MeetingsRepository::update_meeting_title(&pool, "meeting-1", "Manual")
            .await
            .unwrap());

        let row: (String, bool, String) = sqlx::query_as(
            "SELECT m.title, m.title_is_manual, c.meeting_name
             FROM meetings m
             JOIN transcript_chunks c ON c.meeting_id = m.id
             WHERE m.id = 'meeting-1'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(row, ("Manual".to_string(), true, "Manual".to_string()));
    }

    #[tokio::test]
    async fn placeholder_title_migration_restores_automatic_titles_only() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::raw_sql(
            "CREATE TABLE meetings (id TEXT PRIMARY KEY, title TEXT NOT NULL, \
                created_at TEXT NOT NULL, title_is_manual INTEGER NOT NULL DEFAULT 1); \
             CREATE TABLE transcript_chunks (meeting_id TEXT NOT NULL, meeting_name TEXT); \
             INSERT INTO meetings (id, title, created_at, title_is_manual) VALUES \
                ('placeholder', '<Add Title here>', '2026-09-28T14:30:05.123+00:00', 0), \
                ('other-case', 'add title HERE', '2026-09-27 09:01:02', 0), \
                ('typed', '<Add Title here>', '2026-09-26T08:00:00Z', 1), \
                ('named', 'Quarterly Review', '2026-09-25T08:00:00Z', 0); \
             INSERT INTO transcript_chunks (meeting_id, meeting_name) VALUES \
                ('placeholder', '<Add Title here>'), ('typed', '<Add Title here>');",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::raw_sql(include_str!(
            "../../../migrations/20260928010000_reset_placeholder_titles.sql"
        ))
        .execute(&pool)
        .await
        .unwrap();

        let titles: Vec<(String, String)> =
            sqlx::query_as("SELECT id, title FROM meetings ORDER BY id")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(
            titles,
            vec![
                ("named".to_string(), "Quarterly Review".to_string()),
                ("other-case".to_string(), "Meeting 2026-09-27_09-01-02".to_string()),
                ("placeholder".to_string(), "Meeting 2026-09-28_14-30-05".to_string()),
                ("typed".to_string(), "<Add Title here>".to_string()),
            ]
        );
        assert!(crate::database::repositories::transcript::is_default_meeting_title(
            &titles[2].1
        ));

        let chunks: Vec<(String, String)> = sqlx::query_as(
            "SELECT meeting_id, meeting_name FROM transcript_chunks ORDER BY meeting_id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            chunks,
            vec![
                ("placeholder".to_string(), "Meeting 2026-09-28_14-30-05".to_string()),
                ("typed".to_string(), "<Add Title here>".to_string()),
            ]
        );
    }
}

async fn delete_meeting_with_transaction(
    transaction: &mut SqliteConnection,
    meeting_id: &str,
) -> Result<Option<DeletedMeeting>, SqlxError> {
    // Return only the job removed by this transaction. A delayed post-commit
    // signal must not affect a replacement job for the same meeting ID.
    let deleted = sqlx::query_as::<_, DeletedMeeting>(
        "SELECT s.process_id AS summary_process_id FROM meetings m
         LEFT JOIN summary_processes s ON s.meeting_id = m.id WHERE m.id = ?",
    )
    .bind(meeting_id)
    .fetch_optional(&mut *transaction)
    .await?;
    if deleted.is_none() {
        error!("Meeting {} not found for deletion", meeting_id);
        return Ok(None);
    }

    // Delete from related tables in proper order
    // Do not rely on SQLite FK enforcement: portable/legacy databases may have
    // opened connections before foreign_keys was enabled.
    sqlx::query("DELETE FROM person_speakers WHERE meeting_id = ?")
        .bind(meeting_id)
        .execute(&mut *transaction)
        .await?;

    sqlx::query("DELETE FROM meeting_whisper_vocabulary WHERE meeting_id = ?")
        .bind(meeting_id)
        .execute(&mut *transaction)
        .await?;

    sqlx::query("DELETE FROM action_items WHERE meeting_id = ?")
        .bind(meeting_id)
        .execute(&mut *transaction)
        .await?;

    sqlx::query("DELETE FROM meeting_notes WHERE meeting_id = ?")
        .bind(meeting_id)
        .execute(&mut *transaction)
        .await?;

    // 1. Delete from transcript_chunks
    sqlx::query("DELETE FROM transcript_chunks WHERE meeting_id = ?")
        .bind(meeting_id)
        .execute(&mut *transaction)
        .await?;

    // 2. Delete from summary_processes
    sqlx::query("DELETE FROM summary_processes WHERE meeting_id = ?")
        .bind(meeting_id)
        .execute(&mut *transaction)
        .await?;

    // 3. Delete from transcripts
    sqlx::query("DELETE FROM transcripts WHERE meeting_id = ?")
        .bind(meeting_id)
        .execute(&mut *transaction)
        .await?;

    // 4. Finally, delete the meeting
    let result = sqlx::query("DELETE FROM meetings WHERE id = ?")
        .bind(meeting_id)
        .execute(&mut *transaction)
        .await?;

    // Contacts outlive their meetings; only deleting the contact removes it.
    Ok(deleted.filter(|_| result.rows_affected() > 0))
}
