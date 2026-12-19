use super::meeting_notes::{InitialMeetingNotes, MeetingNotesRepository};
use crate::api::{TranscriptSearchResult, TranscriptSegment};
use crate::audio::capture_source::CaptureSource;
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use sqlx::{Connection, Error as SqlxError, SqlitePool};
use tracing::{error, info};
use uuid::Uuid;

pub struct TranscriptsRepository;

/// Label-only input to post-call processing. No text or word alignment can
/// influence a track decision. Equal times keep insertion order on reload.
#[derive(Debug, sqlx::FromRow)]
pub(crate) struct SpeakerTurn {
    pub id: String,
    pub audio_start_time: Option<f64>,
    pub audio_end_time: Option<f64>,
    pub speaker: Option<String>,
    pub capture_source: Option<CaptureSource>,
    pub speaker_edited: bool,
}

impl SpeakerTurn {
    pub fn interval(&self) -> Option<(f64, f64)> {
        let (start, end) = (self.audio_start_time?, self.audio_end_time?);
        (start >= 0.0 && end.is_finite() && end > start).then_some((start, end))
    }

    /// A known track and the edit bit were introduced together. A name
    /// automatically assigned in a previous pass is not a user override.
    /// Older rows lack that distinction, so keep their custom labels.
    pub fn keep_label(&self) -> bool {
        if self.speaker_edited || self.capture_source.is_some() {
            return self.speaker_edited;
        }
        let label = self.speaker.as_deref().unwrap_or_default().trim();
        // Only exact generated components are replaceable; "Speaker Coach"
        // could be someone's name.
        !label.is_empty() && !label.split(" + ").all(|part| {
            let lower = part.trim().to_ascii_lowercase();
            matches!(lower.as_str(), "you" | "guest")
                || lower.strip_prefix("speaker ").is_some_and(|n| {
                    !n.is_empty() && n.bytes().all(|ch| ch.is_ascii_digit())
                })
        })
    }
}

/// Half-open recording interval for speaker alignment only. ASR stores f64
/// seconds and engines emit f32 seconds. Compare rounded milliseconds so
/// touching endpoints and coverage thresholds agree across both native jobs.
/// Never write these rounded values back to a transcript.
#[derive(Clone, Copy)]
pub(crate) struct TurnSpan {
    pub start: u64,
    pub end: u64,
}

impl TurnSpan {
    pub fn of(row: &SpeakerTurn) -> Option<Self> {
        let (start, end) = row.interval()?;
        Self::seconds(start, end)
    }

    pub fn seconds(start: f64, end: f64) -> Option<Self> {
        if !(start >= 0.0 && end.is_finite() && end > start) {
            return None;
        }
        let start = (start * 1000.0).round() as u64;
        let end = (end * 1000.0).round() as u64;
        (end > start).then_some(Self { start, end })
    }

    pub fn duration(self) -> u64 {
        self.end - self.start
    }

    pub fn intersect(self, other: Self) -> Option<Self> {
        let start = self.start.max(other.start);
        let end = self.end.min(other.end);
        (end > start).then_some(Self { start, end })
    }
}

pub(crate) async fn speaker_turns(
    conn: &mut sqlx::SqliteConnection,
    meeting_id: &str,
) -> Result<Vec<SpeakerTurn>, SqlxError> {
    sqlx::query_as(
        "SELECT id, audio_start_time, audio_end_time, speaker, capture_source, speaker_edited
         FROM transcripts WHERE meeting_id = ? ORDER BY audio_start_time, rowid",
    )
    .bind(meeting_id)
    .fetch_all(conn)
    .await
}

pub struct SavedTranscript {
    pub meeting_id: String,
    /// None: no draft supplied. Only Some(true) authorizes clearing the draft.
    pub notes_saved: Option<bool>,
}

impl TranscriptsRepository {
    /// Saves a new meeting and its associated transcript segments.
    /// This function uses a transaction to ensure that either both the meeting
    /// and all its transcripts are saved, or none of them are.
    pub async fn save_transcript(
        pool: &SqlitePool,
        meeting_title: &str,
        transcripts: &[TranscriptSegment],
        folder_path: Option<String>,
        recording_started_at: Option<DateTime<Utc>>,
        initial_notes: Option<InitialMeetingNotes>,
    ) -> Result<SavedTranscript, SqlxError> {
        let meeting_id = format!("meeting-{}", Uuid::new_v4());

        let mut conn = pool.acquire().await?;
        let mut transaction = conn.begin().await?;

        let now = Utc::now();
        let recording_started_at = recording_started_at.unwrap_or(now);
        let title_is_manual = !is_default_meeting_title(meeting_title);

        // 1. Create the new meeting
        let result = sqlx::query(
            "INSERT INTO meetings
             (id, title, created_at, updated_at, folder_path, title_is_manual)
             VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(&meeting_id)
        .bind(meeting_title)
        .bind(recording_started_at)
        .bind(now)
        .bind(&folder_path)
        .bind(title_is_manual)
        .execute(&mut *transaction)
        .await;

        if let Err(e) = result {
            error!("Failed to create meeting '{}': {}", meeting_title, e);
            transaction.rollback().await?;
            return Err(e);
        }

        info!("Successfully created meeting with id: {}", meeting_id);

        // 2. Save each transcript segment with audio timing fields
        for segment in transcripts {
            let transcript_id = format!("transcript-{}", Uuid::new_v4());
            let timestamp = match segment.audio_start_time {
                Some(offset) => timestamp_from_offset(recording_started_at, offset)?,
                None => segment.timestamp.clone(),
            };
            let result = insert_segment(
                &mut transaction, &meeting_id, &transcript_id, &timestamp, segment,
            ).await;

            if let Err(e) = result {
                error!(
                    "Failed to save transcript segment for meeting {}: {}",
                    meeting_id, e
                );
                transaction.rollback().await?;
                return Err(e);
            }
        }

        info!(
            "Successfully saved {} transcript segments for meeting {}",
            transcripts.len(),
            meeting_id
        );

        crate::database::repositories::person::PeopleRepository::link_named_speakers(
            &mut transaction,
            &meeting_id,
            transcripts,
        )
        .await?;

        // A library refresh can observe the meeting as soon as COMMIT returns,
        // even before the Stop caller receives its ID. Seed the row here. A
        // notes-only failure must still allow saving the transcript, as before.
        let notes_saved = if let Some(notes) = initial_notes {
            let mut savepoint = transaction.begin().await?;
            match MeetingNotesRepository::insert_initial(&mut savepoint, &meeting_id, notes).await {
                Ok(()) => {
                    savepoint.commit().await?;
                    Some(true)
                }
                Err(_) => {
                    savepoint.rollback().await?;
                    error!("Failed to save initial notes for meeting {}", meeting_id);
                    Some(false)
                }
            }
        } else {
            None
        };
        transaction.commit().await?;

        Ok(SavedTranscript { meeting_id, notes_saved })
    }

    /// Searches for a query string across a meeting's transcript text, its
    /// generated summary, and its title. Returns one result per matching
    /// meeting (deduplicated), preferring a transcript snippet for context,
    /// then a summary snippet, then the title.
    pub async fn search_transcripts(
        pool: &SqlitePool,
        query: &str,
    ) -> Result<Vec<TranscriptSearchResult>, SqlxError> {
        if query.trim().is_empty() {
            return Ok(Vec::new());
        }

        let search_query = format!("%{}%", query.to_lowercase());

        let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
        let mut results: Vec<TranscriptSearchResult> = Vec::new();

        // 1. Transcript text matches — richest context (a snippet around the hit).
        // The first match supplies each meeting's snippet, even when an index changes the join order.
        let transcript_rows = sqlx::query_as::<_, (String, String, String, String)>(
            "SELECT m.id, m.title, t.transcript, t.timestamp
             FROM meetings m
             JOIN transcripts t ON m.id = t.meeting_id
             WHERE LOWER(t.transcript) LIKE ?
             ORDER BY m.updated_at DESC, t.rowid",
        )
        .bind(&search_query)
        .fetch_all(pool)
        .await?;

        for (id, title, transcript, timestamp) in transcript_rows {
            if seen.insert(id.clone()) {
                let match_context = Self::get_match_context(&transcript, query);
                results.push(TranscriptSearchResult {
                    id,
                    title,
                    match_context,
                    timestamp,
                });
            }
        }

        // 2. Summary matches — for meetings not already matched via transcript.
        let summary_rows = sqlx::query_as::<_, (String, String, String, String)>(
            "SELECT m.id, m.title, s.result, m.updated_at
             FROM meetings m
             JOIN summary_processes s ON m.id = s.meeting_id
             WHERE s.result IS NOT NULL AND LOWER(s.result) LIKE ?
             ORDER BY m.updated_at DESC",
        )
        .bind(&search_query)
        .fetch_all(pool)
        .await?;

        for (id, title, result, timestamp) in summary_rows {
            if seen.insert(id.clone()) {
                let match_context = Self::get_match_context(&result, query);
                results.push(TranscriptSearchResult {
                    id,
                    title,
                    match_context,
                    timestamp,
                });
            }
        }

        // 3. Title matches — catch meetings found purely by name.
        let title_rows = sqlx::query_as::<_, (String, String, String)>(
            "SELECT id, title, updated_at
             FROM meetings
             WHERE LOWER(title) LIKE ?
             ORDER BY updated_at DESC",
        )
        .bind(&search_query)
        .fetch_all(pool)
        .await?;

        for (id, title, timestamp) in title_rows {
            if seen.insert(id.clone()) {
                let match_context = format!("Title match: {}", title);
                results.push(TranscriptSearchResult {
                    id,
                    title,
                    match_context,
                    timestamp,
                });
            }
        }

        Ok(results)
    }

    /// Helper function to extract a snippet of text around the first match of a
    /// query. UTF-8 safe: byte offsets are clamped and snapped to character
    /// boundaries so summaries/JSON containing multi-byte characters never
    /// cause a slice panic.
    fn get_match_context(text: &str, query: &str) -> String {
        let text_lower = text.to_lowercase();
        let query_lower = query.to_lowercase();
        let text_len = text.len();

        match text_lower.find(&query_lower) {
            Some(match_index) => {
                let mut start_index = match_index.saturating_sub(100).min(text_len);
                let mut end_index = (match_index + query.len() + 100).min(text_len);
                if start_index > end_index {
                    start_index = end_index;
                }
                // Snap to char boundaries (lowercasing can shift byte lengths).
                while start_index > 0 && !text.is_char_boundary(start_index) {
                    start_index -= 1;
                }
                while end_index < text_len && !text.is_char_boundary(end_index) {
                    end_index += 1;
                }

                let mut context = String::new();
                if start_index > 0 {
                    context.push_str("...");
                }
                context.push_str(&text[start_index..end_index]);
                if end_index < text_len {
                    context.push_str("...");
                }
                context
            }
            None => text.chars().take(200).collect(), // Fallback to the start of the text
        }
    }
}

/// Live capture uses temporary WebView IDs and wall-clock display times.
/// Batch ASR already has final database IDs and reconstructed timestamps.
pub(crate) async fn insert_segment(
    conn: &mut sqlx::SqliteConnection,
    meeting_id: &str,
    id: &str,
    timestamp: &str,
    segment: &TranscriptSegment,
) -> Result<(), SqlxError> {
    sqlx::query(
        "INSERT INTO transcripts (id, meeting_id, transcript, timestamp, audio_start_time,
             audio_end_time, duration, speaker, capture_source, speaker_edited)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(id)
    .bind(meeting_id)
    .bind(&segment.text)
    .bind(timestamp)
    .bind(segment.audio_start_time)
    .bind(segment.audio_end_time)
    .bind(segment.duration)
    .bind(&segment.speaker)
    .bind(segment.capture_source)
    .bind(segment.speaker_edited)
    .execute(conn)
    .await?;
    Ok(())
}

pub(crate) fn timestamp_from_offset(
    recording_started_at: DateTime<Utc>,
    offset_seconds: f64,
) -> Result<String, SqlxError> {
    if !offset_seconds.is_finite() || offset_seconds < 0.0 {
        return Err(SqlxError::Protocol(format!(
            "invalid transcript audio offset: {offset_seconds}"
        )));
    }

    let micros = offset_seconds * 1_000_000.0;
    if micros > i64::MAX as f64 {
        return Err(SqlxError::Protocol(format!(
            "transcript audio offset is too large: {offset_seconds}"
        )));
    }

    recording_started_at
        .checked_add_signed(Duration::microseconds(micros.round() as i64))
        .ok_or_else(|| {
            SqlxError::Protocol(format!(
                "transcript timestamp overflow for offset: {offset_seconds}"
            ))
        })
        .map(|timestamp| timestamp.to_rfc3339_opts(SecondsFormat::Millis, true))
}

pub(crate) fn is_default_meeting_title(title: &str) -> bool {
    let title = title.trim();
    if matches!(title, "+ New Call" | "New Meeting") {
        return true;
    }
    // Current format: "Meeting · Mon, Sep 28 · 2:30 PM" (see lib/meeting-titles.ts).
    if title.starts_with("Meeting · ") {
        return true;
    }

    let Some(timestamp) = title.strip_prefix("Meeting ") else {
        return false;
    };
    matches_timestamp_shape(timestamp, 17, &[2, 5, 8, 11, 14], b'_')
        || (matches_timestamp_shape(timestamp, 19, &[4, 7, 13, 16], b'-')
            && timestamp.as_bytes().get(10) == Some(&b'_'))
}

fn matches_timestamp_shape(
    value: &str,
    expected_len: usize,
    separator_positions: &[usize],
    separator: u8,
) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == expected_len
        && bytes.iter().enumerate().all(|(index, byte)| {
            if separator_positions.contains(&index) {
                *byte == separator
            } else if expected_len == 19 && index == 10 {
                *byte == b'_'
            } else {
                byte.is_ascii_digit()
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::repositories::person::PeopleRepository;

    // (meeting index, ANALYZE). Each case gets fresh planner statistics.
    const SEARCH_LAYOUTS: [(bool, bool); 4] =
        [(false, false), (false, true), (true, false), (true, true)];

    async fn search_pool(indexed: bool, analyze: bool) -> sqlx::Result<SqlitePool> {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await?;
        sqlx::migrate!("./migrations").run(&pool).await?;
        // Exercise both library layouts even when the embedded migrations include #72.
        sqlx::query(if indexed {
            "CREATE INDEX IF NOT EXISTS idx_transcripts_meeting_id ON transcripts(meeting_id)"
        } else {
            "DROP INDEX IF EXISTS idx_transcripts_meeting_id"
        })
        .execute(&pool)
        .await?;
        // A and B tie, but their turns arrive in reverse meeting order. Unrelated
        // rows give ANALYZE a reason to choose a meeting-first join.
        sqlx::raw_sql(
            "INSERT INTO meetings(id, title, created_at, updated_at) VALUES
                ('a', 'A', '2026-09-02', '2026-09-02'),
                ('b', 'B', '2026-09-02', '2026-09-02'),
                ('old', 'Old', '2026-09-01', '2026-09-03'),
                ('new', 'New', '2026-09-03', '2026-09-01');
             INSERT INTO transcripts(id, meeting_id, transcript, timestamp, audio_start_time, speaker) VALUES
                ('z', 'b', 'needle B first', '12:00', 9, 'Pat'),
                ('a', 'a', 'needle A first', '12:00', 9, 'Pat'),
                ('y', 'b', 'needle B second', '12:00', NULL, 'Pat'),
                ('b', 'a', 'needle A second', '12:00', NULL, 'Pat'),
                ('c', 'new', 'needle new', '12:00', 15, 'Pat'),
                ('d', 'old', 'needle old', '12:00', NULL, 'Pat'),
                ('e', 'b', 'later alias', '12:00', 9, 'P. Lee'),
                ('f', 'a', 'earlier clock', '11:59', 9, 'Pat'),
                ('g', 'a', 'not mapped here', '10:00', 1, 'P. Lee');
             UPDATE transcripts SET duration = 1.5 WHERE audio_start_time IS NOT NULL;
             WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100)
             INSERT INTO transcripts(id, meeting_id, transcript, timestamp, audio_start_time, speaker)
                SELECT m.id || i, m.id, 'unrelated', '12:00', 9, 'Other' FROM meetings m, n;
             INSERT INTO people(id, display_name, normalized_name, created_at, updated_at)
                VALUES ('p', 'Pat', 'pat', '2026-09-02', '2026-09-02');
             INSERT INTO person_speakers(person_id, meeting_id, speaker_label)
                VALUES ('p', 'b', 'P. Lee'), ('p', 'b', 'Pat'), ('p', 'a', 'Pat');",
        )
        .execute(&pool)
        .await?;
        if analyze {
            sqlx::query("ANALYZE").execute(&pool).await?;
        }
        Ok(pool)
    }

    #[tokio::test]
    async fn search_ties_keep_first_snippet_per_meeting_in_update_order() -> sqlx::Result<()> {
        for (indexed, analyze) in SEARCH_LAYOUTS {
            let pool = search_pool(indexed, analyze).await?;
            let hits = TranscriptsRepository::search_transcripts(&pool, "needle").await?;
            let snippets: Vec<_> = hits
                .iter()
                .map(|h| (h.id.as_str(), h.match_context.as_str()))
                .collect();
            assert_eq!(
                snippets,
                [
                    ("old", "needle old"),
                    ("b", "needle B first"),
                    ("a", "needle A first"),
                    ("new", "needle new"),
                ],
                "indexed={indexed}, analyze={analyze}"
            );
        }
        Ok(())
    }

    #[tokio::test]
    async fn search_ties_keep_global_candidates_before_ranking() -> sqlx::Result<()> {
        for (indexed, analyze) in SEARCH_LAYOUTS {
            let pool = search_pool(indexed, analyze).await?;
            // The SQL limit cuts through NULL starts at 2 and equal timed
            // starts at 4. Final ranking still compares the result IDs.
            for (limit, expected) in [(2, vec!["c", "y"]), (4, vec!["b", "c", "y", "z"])] {
                let hits = PeopleRepository::global_search(&pool, "needle", Some(limit)).await?;
                let ids: Vec<_> = hits.iter().map(|h| h.id.as_str()).collect();
                assert_eq!(ids, expected, "indexed={indexed}, analyze={analyze}");
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn search_ties_keep_person_excerpts_and_context_scoped() -> sqlx::Result<()> {
        for (indexed, analyze) in SEARCH_LAYOUTS {
            let pool = search_pool(indexed, analyze).await?;
            // Pat is linked only in A and B, and the second alias only in B.
            let profile = PeopleRepository::get_profile(&pool, "p").await?;
            let (_, meetings) = PeopleRepository::load_person_context(&pool, "p").await?;
            assert_eq!(profile.meetings.len(), 2);
            assert_eq!(meetings.len(), 2);
            for meeting in meetings {
                let excerpt = profile
                    .meetings
                    .iter()
                    .find(|m| m.meeting_id == meeting.meeting_id)
                    .unwrap()
                    .excerpt
                    .as_deref();
                let texts: Vec<_> = meeting.messages.iter().map(|m| m.text.as_str()).collect();
                let expected = match meeting.meeting_id.as_str() {
                    "a" => ["earlier clock", "needle A first", "needle A second"],
                    "b" => ["needle B first", "later alias", "needle B second"],
                    _ => panic!("unmapped meeting in person context"),
                };
                assert_eq!(texts, expected, "indexed={indexed}, analyze={analyze}");
                assert_eq!(
                    excerpt,
                    Some(expected[0]),
                    "indexed={indexed}, analyze={analyze}"
                );
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn capture_source_upgrade_preserves_old_rows_without_guessing_a_track() {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        let mut prior = sqlx::migrate!("./migrations");
        prior.migrations.to_mut().retain(|m| m.version < 20261219172900);
        prior.run(&pool).await.unwrap();
        sqlx::raw_sql(
            "INSERT INTO meetings (id,title,created_at,updated_at)
                VALUES ('m','Sample','2026-01-01T12:00:00Z','2026-01-01T12:00:01Z');
             INSERT INTO transcripts
                (id,meeting_id,transcript,timestamp,speaker,audio_start_time,audio_end_time,duration,summary)
             VALUES
                ('z','m',' First. 世界 ','a','You',1.125,2.0,0.875,'keep'),
                ('a','m','First.','b','Guest',1.125,2.0,0.875,NULL),
                ('b','m','Third.','c','Speaker 0',2.0,3.0,1.0,NULL),
                ('c','m','Fourth.','d','You + Alice',3.0,4.0,1.0,NULL),
                ('d','m','Unknown','e',NULL,NULL,NULL,NULL,NULL);",
        )
        .execute(&pool)
        .await
        .unwrap();
        let snapshot = "SELECT json_array(rowid,id,meeting_id,transcript,timestamp,speaker,
                        audio_start_time,audio_end_time,duration,summary) FROM transcripts ORDER BY rowid";
        let before: Vec<String> = sqlx::query_scalar(snapshot).fetch_all(&pool).await.unwrap();
        let all = sqlx::migrate!("./migrations");
        all.run(&pool).await.unwrap();
        all.run(&pool).await.unwrap();
        assert_eq!(sqlx::query_scalar::<_, String>(snapshot).fetch_all(&pool).await.unwrap(), before);
        let rows = speaker_turns(&mut *pool.acquire().await.unwrap(), "m").await.unwrap();
        assert_eq!(rows.len(), 5);
        assert!(rows.iter().all(|row| row.capture_source.is_none() && !row.speaker_edited));
        for invalid in ["capture_source = 'You'", "capture_source = 'mixed'", "speaker_edited = 2"] {
            assert!(sqlx::query(&format!("UPDATE transcripts SET {invalid}"))
                .execute(&pool).await.is_err());
        }
        assert_eq!(sqlx::query_scalar::<_, String>("PRAGMA integrity_check")
            .fetch_one(&pool).await.unwrap(), "ok");
    }

    #[tokio::test]
    async fn save_links_live_named_speaker_for_enrollment() {
        let pool = SqlitePool::connect(":memory:").await.unwrap();
        sqlx::raw_sql(
            "CREATE TABLE meetings (id TEXT PRIMARY KEY, title TEXT, created_at TEXT, updated_at TEXT, folder_path TEXT, title_is_manual INTEGER); \
             CREATE TABLE transcripts (id TEXT PRIMARY KEY, meeting_id TEXT, transcript TEXT, timestamp TEXT, audio_start_time REAL, audio_end_time REAL, duration REAL, speaker TEXT, capture_source TEXT, speaker_edited INTEGER); \
             CREATE TABLE people (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, normalized_name TEXT NOT NULL UNIQUE, notes TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL); \
             CREATE TABLE person_speakers (person_id TEXT NOT NULL, meeting_id TEXT NOT NULL, speaker_label TEXT NOT NULL, UNIQUE(meeting_id, speaker_label));"
        ).execute(&pool).await.unwrap();
        let make_turn = |speaker: &str| TranscriptSegment {
            id: "unused".into(), text: "Hello".into(), timestamp: "2026-09-27T00:00:00Z".into(),
            audio_start_time: Some(0.0), audio_end_time: Some(2.0), duration: Some(2.0),
            speaker: Some(speaker.into()),
            capture_source: Some(CaptureSource::System), speaker_edited: true,
            matched_person_id: None,
        };
        let meeting = TranscriptsRepository::save_transcript(&pool, "Test", &[make_turn("Alice"), make_turn("Speaker 2")], None, None, None)
            .await.unwrap();
        assert_eq!(meeting.notes_saved, None);
        let linked: Vec<String> = sqlx::query_scalar("SELECT speaker_label FROM person_speakers WHERE meeting_id = ?")
            .bind(meeting.meeting_id).fetch_all(&pool).await.unwrap();
        assert_eq!(linked, vec!["Alice"]);
    }

    #[tokio::test]
    async fn meeting_notes_handoff_and_delete_preserve_the_single_owner() {
        use super::super::meeting::MeetingsRepository;
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::migrate!("./migrations").run(&pool).await.unwrap();
        sqlx::query("PRAGMA foreign_keys = OFF").execute(&pool).await.unwrap();
        let seed = || InitialMeetingNotes {
            markdown: None,
            json: Some(serde_json::json!([{"type":"image","props":{"url":"fixture.png"}}])),
        };
        let saved = TranscriptsRepository::save_transcript(&pool, "Test", &[], None, None, Some(seed()))
            .await.unwrap();
        assert_eq!(saved.notes_saved, Some(true));
        let id = &saved.meeting_id;
        let read = || MeetingNotesRepository::get(&pool, id, true);
        assert_eq!(read().await.unwrap().unwrap().json, seed().json);
        MeetingNotesRepository::save(&pool, id, Some("Edited".into()), None).await.unwrap();
        let mut conn = pool.acquire().await.unwrap();
        assert!(MeetingNotesRepository::insert_initial(&mut conn, id, seed()).await.is_err());
        drop(conn);
        assert_eq!(read().await.unwrap().unwrap().markdown.as_deref(), Some("Edited"));
        assert!(MeetingsRepository::delete_meeting(&pool, id).await.unwrap().is_some());
        assert!(matches!(
            MeetingNotesRepository::save(&pool, id, Some("Late edit".into()), None).await,
            Err(SqlxError::RowNotFound)
        ));
        assert!(read().await.unwrap().is_none());
    }

    #[tokio::test]
    async fn meeting_notes_handoff_reports_failure_without_losing_the_transcript() {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::migrate!("./migrations").run(&pool).await.unwrap();
        // FAIL can leave the row inserted unless the savepoint rolls back.
        sqlx::raw_sql(
            "CREATE TRIGGER fail_notes AFTER INSERT ON meeting_notes
             BEGIN SELECT RAISE(FAIL, 'synthetic note failure'); END;"
        ).execute(&pool).await.unwrap();
        let turn = TranscriptSegment {
            id: "unused".into(), text: "Retain me".into(), timestamp: "2026-09-27T00:00:00Z".into(),
            audio_start_time: None, audio_end_time: None, duration: None, speaker: None,
            capture_source: None, speaker_edited: false,
            matched_person_id: None,
        };
        let notes = InitialMeetingNotes { markdown: Some("Live draft".into()), json: None };
        let saved = TranscriptsRepository::save_transcript(&pool, "Test", &[turn], None, None, Some(notes))
            .await.unwrap();
        assert_eq!(saved.notes_saved, Some(false));
        let text: String = sqlx::query_scalar("SELECT transcript FROM transcripts WHERE meeting_id = ?")
            .bind(&saved.meeting_id).fetch_one(&pool).await.unwrap();
        assert_eq!(text, "Retain me");
        assert!(MeetingNotesRepository::get(&pool, &saved.meeting_id, true).await.unwrap().is_none());
    }

    #[test]
    fn timestamp_uses_recording_start_and_fractional_offset() {
        let start = DateTime::parse_from_rfc3339("2026-08-30T23:59:50Z")
            .unwrap()
            .with_timezone(&Utc);
        assert_eq!(
            timestamp_from_offset(start, 14.97).unwrap(),
            "2026-08-31T00:00:04.970Z"
        );
    }

    #[test]
    fn timestamp_rejects_invalid_offsets() {
        let start = Utc::now();
        assert!(timestamp_from_offset(start, -1.0).is_err());
        assert!(timestamp_from_offset(start, f64::NAN).is_err());
        assert!(timestamp_from_offset(start, f64::INFINITY).is_err());
    }

    #[test]
    fn default_title_detection_is_conservative() {
        assert!(is_default_meeting_title("Meeting 30_08_26_12_34_56"));
        assert!(is_default_meeting_title("Meeting 2026-08-30_12-34-56"));
        assert!(is_default_meeting_title("New Meeting"));
        assert!(!is_default_meeting_title("Meeting with Ada"));
        assert!(!is_default_meeting_title("Quarterly Review"));
    }
}
