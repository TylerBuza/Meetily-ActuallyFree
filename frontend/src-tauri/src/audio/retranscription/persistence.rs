//! Admission takes a compact version of the transcript the user agreed to
//! replace. Compare it under SQLite's writer lock, even if this job spent hours
//! paused. Renaming a meeting or changing its notes need not invalidate ASR.

use super::queue::Queue;
use crate::api::TranscriptSegment;
use crate::database::models::{DateTimeUtc, Transcript};
use crate::database::repositories::{
    person::{removed_speaker_names, PeopleRepository},
    transcript::{insert_segment, speaker_turns, SpeakerTurn, TurnSpan},
};
use anyhow::{anyhow, ensure, Result};
use chrono::{DateTime, Utc};
use futures_util::TryStreamExt;
use sha2::{Digest, Sha256};
use sqlx::{SqliteConnection, SqlitePool};

pub(super) struct Target {
    pub meeting_id: String,
    pub folder: String,
    pub created_at: DateTime<Utc>,
    version: [u8; 32],
}

async fn read_version(
    db: &mut SqliteConnection,
    meeting_id: &str,
) -> Result<[u8; 32]> {
    let mut hash = Sha256::new();
    let mut rows = sqlx::query_as::<_, Transcript>(
        "SELECT * FROM transcripts WHERE meeting_id = ? ORDER BY id",
    )
    .bind(meeting_id)
    .fetch(db);
    while let Some(row) = rows.try_next().await? {
        hash.update(serde_json::to_vec(&row)?);
    }
    Ok(hash.finalize().into())
}

impl Target {
    pub async fn capture(
        pool: &SqlitePool,
        meeting_id: String,
        folder: String,
    ) -> Result<(Self, String)> {
        let mut tx = pool.begin().await?;
        let (created, title): (DateTimeUtc, String) = sqlx::query_as(
            "SELECT created_at, title FROM meetings WHERE id = ? AND folder_path = ?",
        )
        .bind(&meeting_id)
        .bind(&folder)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| anyhow!("The meeting was removed or its recording folder changed."))?;
        let version = read_version(&mut tx, &meeting_id).await?;
        tx.commit().await?;
        Ok((
            Self {
                meeting_id,
                folder,
                created_at: created.0,
                version,
            },
            title,
        ))
    }

    pub async fn verify(
        &self,
        db: &mut SqliteConnection,
    ) -> Result<()> {
        let created: Option<DateTimeUtc> =
            sqlx::query_scalar("SELECT created_at FROM meetings WHERE id = ? AND folder_path = ?")
                .bind(&self.meeting_id)
                .bind(&self.folder)
                .fetch_optional(&mut *db)
                .await?;
        ensure!(
            created.map(|value| value.0) == Some(self.created_at),
            "The meeting was removed or its recording changed."
        );
        ensure!(
            read_version(db, &self.meeting_id).await? == self.version,
            "The transcript or its speaker labels changed. Review the edits before trying again."
        );
        Ok(())
    }
}

fn restore_speaker_edit(segment: &mut TranscriptSegment, previous: &[SpeakerTurn]) {
    let (Some(start), Some(end)) = (segment.audio_start_time, segment.audio_end_time) else {
        return;
    };
    let Some(line) = TurnSpan::seconds(start, end) else { return };
    // Require an unambiguous edit covering half the new turn. The mix cannot
    // inherit a track edit, and a legacy name does not identify either track.
    let mut candidate: Option<&SpeakerTurn> = None;
    let mut through = line.start;
    let mut covered = 0;
    for row in previous {
        let Some(span) = TurnSpan::of(row) else { continue };
        if span.start >= line.end {
            break;
        }
        let Some(overlap) = line.intersect(span) else { continue };
        if overlap.duration() <= 50 {
            continue;
        }
        if row.capture_source != segment.capture_source {
            if segment.capture_source.is_none() {
                return;
            }
            continue;
        }
        let legacy_name = row.capture_source.is_none() && row.keep_label()
            && row.speaker.as_deref().is_some_and(|label| {
                !label.trim().eq_ignore_ascii_case("unknown") && !label.contains(" + ")
            });
        if (!row.speaker_edited && !legacy_name) || candidate.is_some_and(|other| other.speaker != row.speaker) {
            return;
        }
        if candidate.is_none() || row.speaker_edited {
            candidate = Some(row);
        }
        covered += overlap.end.saturating_sub(through.max(overlap.start));
        through = through.max(overlap.end);
    }
    if let Some(row) = candidate.filter(|_| covered >= line.duration().div_ceil(2)) {
        segment.speaker = row.speaker.clone();
        segment.speaker_edited = row.speaker_edited;
    }
}

/// Called with the speaker operation and file publication guards held. `false`
/// means the caller should park *after releasing them*. A cancelled tentative
/// replacement rolls back even if every INSERT already succeeded.
pub(super) async fn replace(
    queue: &Queue,
    id: &str,
    pool: &SqlitePool,
    target: &mut Target,
    recording_start: DateTime<Utc>,
    segments: &mut [TranscriptSegment],
) -> Result<bool> {
    ensure!(
        !segments.is_empty() && segments.iter().all(|row| !row.text.trim().is_empty()),
        "No usable speech was transcribed."
    );
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    target.verify(&mut tx).await?;
    let previous = speaker_turns(&mut tx, &target.meeting_id).await?;
    let mut remaining = previous.as_slice();
    for (index, segment) in segments.iter_mut().enumerate() {
        if index % 32 == 0 && queue.interrupted(id) {
            tx.rollback().await?;
            return Ok(false);
        }
        if let Some(start) = segment.audio_start_time {
            while let Some(first) = remaining.first() {
                if first.interval().is_some_and(|(_, end)| end > start) {
                    break;
                }
                remaining = &remaining[1..];
            }
        }
        restore_speaker_edit(segment, remaining);
    }
    let removed = removed_speaker_names(&previous, segments.iter().filter_map(|row| row.speaker.as_deref()));

    if recording_start != target.created_at {
        sqlx::query("UPDATE meetings SET created_at = ? WHERE id = ?")
            .bind(recording_start)
            .bind(&target.meeting_id)
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query("DELETE FROM transcripts WHERE meeting_id = ?")
        .bind(&target.meeting_id)
        .execute(&mut *tx)
        .await?;
    for row in segments {
        if queue.interrupted(id) {
            tx.rollback().await?;
            return Ok(false);
        }
        insert_segment(&mut tx, &target.meeting_id, &row.id, &row.timestamp, row).await?;
    }
    PeopleRepository::unlink_removed_speakers(&mut tx, &target.meeting_id, removed).await?;
    let version = read_version(&mut tx, &target.meeting_id).await?;
    if !queue.claim_save(id).map_err(anyhow::Error::msg)? {
        tx.rollback().await?;
        return Ok(false);
    }
    // Managed SQLite connections notify the export worker only at commit.
    tx.commit().await?;
    target.created_at = recording_start;
    target.version = version;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::capture_source::CaptureSource;
    use crate::audio::retranscription::queue::{Action, Kind, Status};

    async fn fixture() -> (SqlitePool, Queue, Target) {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        // Deliberately omit foreign keys, as on legacy portable connections.
        sqlx::raw_sql(
            "CREATE TABLE meetings (id TEXT PRIMARY KEY, title TEXT, folder_path TEXT, created_at TEXT);
             CREATE TABLE transcripts (id TEXT PRIMARY KEY, meeting_id TEXT, transcript TEXT, timestamp TEXT,
                 audio_start_time REAL, audio_end_time REAL, duration REAL, speaker TEXT, summary TEXT,
                  action_items TEXT, key_points TEXT, capture_source TEXT, speaker_edited INTEGER NOT NULL DEFAULT 0);
             CREATE TABLE summary_processes (meeting_id TEXT, result TEXT, user_edited INTEGER);
              CREATE TABLE person_speakers (meeting_id TEXT, speaker_label TEXT, component_key TEXT);
             INSERT INTO meetings VALUES ('a','first','folder-A','2026-09-01T00:00:00Z'),
                 ('b','second','folder-B','2026-09-01T00:00:00Z');
             INSERT INTO transcripts VALUES
                  ('old','a','protected edit','original',0,2,2,'Avery',NULL,NULL,NULL,'system',1),
                  ('other','b','unrelated','original',0,2,2,'Sam',NULL,NULL,NULL,NULL,0);
             INSERT INTO summary_processes VALUES ('a','edited notes',1);
              INSERT INTO person_speakers VALUES ('a','Avery','avery');"
        ).execute(&pool).await.unwrap();
        let (target, title) = Target::capture(&pool, "a".into(), "folder-A".into())
            .await
            .unwrap();
        let queue = Queue::new();
        queue
            .add("job".into(), "a".into(), title, Kind::Manual)
            .unwrap();
        queue.turn("job").await.unwrap();
        (pool, queue, target)
    }

    fn rows() -> Vec<TranscriptSegment> {
        ["mic", "remote"]
            .into_iter()
            .map(|id| TranscriptSegment {
                id: id.to_string(),
                text: format!("new {id}"),
                timestamp: "2026-09-01T00:00:01Z".into(),
                audio_start_time: Some(1.0),
                audio_end_time: Some(1.5),
                duration: Some(0.5),
                speaker: Some(if id == "mic" { "You" } else { "Guest" }.into()),
                capture_source: Some(if id == "mic" { CaptureSource::Mic } else { CaptureSource::System }),
                speaker_edited: false,
                matched_person_id: None,
            })
            .collect()
    }

    async fn protected(pool: &SqlitePool, old: bool) {
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM transcripts WHERE id='old' AND transcript='protected edit'
             AND timestamp='original' AND speaker='Avery' AND audio_start_time=0 AND audio_end_time=2"
        ).fetch_one(pool).await.unwrap();
        assert_eq!(count, i64::from(old));
        let protected: (String, String, String) = sqlx::query_as(
            "SELECT transcript, result, speaker_label FROM transcripts, summary_processes, person_speakers
             WHERE transcripts.id='other' AND transcripts.meeting_id='b' AND user_edited=1"
        ).fetch_one(pool).await.unwrap();
        assert_eq!(
            protected,
            ("unrelated".into(), "edited notes".into(), "Avery".into())
        );
    }

    async fn publication_fixture(folder: &std::path::Path, id: &str) -> (SqlitePool, Target) {
        use crate::audio::retranscription::QUEUE;
        let (pool, _, _) = fixture().await;
        let path = folder.to_string_lossy().into_owned();
        sqlx::query("UPDATE meetings SET folder_path=? WHERE id='a'")
            .bind(&path)
            .execute(&pool)
            .await
            .unwrap();
        let (target, title) = Target::capture(&pool, "a".into(), path).await.unwrap();
        QUEUE
            .add(id.into(), "a".into(), title, Kind::Manual)
            .unwrap();
        QUEUE.turn(id).await.unwrap();
        (pool, target)
    }

    #[tokio::test]
    async fn retranscription_queue_cancel_or_delete_behind_a_pending_write_cannot_touch_files() {
        use crate::audio::retranscription::{publish, LIVE_TEST, PUBLICATION, QUEUE};
        let _test = LIVE_TEST.lock().await;
        for (id, delete) in [("cancel-write", false), ("delete-write", true)] {
            let folder = tempfile::tempdir().unwrap();
            let file = folder.path().join("transcripts.json");
            std::fs::write(&file, "protected").unwrap();
            let (pool, mut target) = publication_fixture(folder.path(), id).await;
            let start = target.created_at;
            let pending = PUBLICATION.lock().await;
            let save = publish(id, &pool, &mut target, start, rows(), 4.0, Some("audio.wav"));
            tokio::pin!(save);
            tokio::select! {
                biased;
                _ = &mut save => panic!("a different writer holds publication"),
                _ = std::future::ready(()) => {}
            }
            if delete {
                sqlx::raw_sql("DELETE FROM transcripts WHERE meeting_id='a'; DELETE FROM meetings WHERE id='a'")
                    .execute(&pool).await.unwrap();
                QUEUE.deleted("a");
            } else {
                QUEUE.control(id, Action::Cancel).unwrap();
            }
            // A cancelled job must let go even before an unrelated write finishes.
            assert!(
                tokio::time::timeout(std::time::Duration::from_secs(2), save)
                    .await
                    .unwrap()
                    .is_err()
            );
            drop(pending);
            assert!(crate::diarization::try_operation_guard().is_ok());
            QUEUE.finish(id, Err("cancelled".into()));
            assert!(!QUEUE.active(Some("a")));
            if !delete {
                QUEUE.control(id, Action::Dismiss).unwrap();
            }
            protected(&pool, !delete).await;
            assert_eq!(std::fs::read_to_string(&file).unwrap(), "protected");
            assert!(!folder.path().join("metadata.json").exists());
            let replacements: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM transcripts WHERE id IN ('mic','remote')")
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            assert_eq!(replacements, 0);
        }
    }

    #[tokio::test]
    async fn retranscription_queue_one_publication_after_live_reports_a_metadata_warning_without_retry(
    ) {
        use crate::audio::retranscription::{publish, LIVE_TEST, PUBLICATION, QUEUE};
        let _test = LIVE_TEST.lock().await;
        let id = "mirror-warning";
        let folder = tempfile::tempdir().unwrap();
        let metadata = folder.path().join("metadata.json");
        let file = folder.path().join("transcripts.json");
        std::fs::write(&metadata, "malformed").unwrap();
        let (pool, mut target) = publication_fixture(folder.path(), id).await;
        sqlx::raw_sql(
            "CREATE TABLE writes (id TEXT);
             CREATE TRIGGER count_writes AFTER INSERT ON transcripts BEGIN INSERT INTO writes VALUES (NEW.id); END;"
        ).execute(&pool).await.unwrap();
        let start = target.created_at;
        let live = QUEUE.reserve_recording();
        let save = publish(id, &pool, &mut target, start, rows(), 4.0, Some("audio.wav"));
        tokio::pin!(save);
        tokio::select! {
            biased;
            _ = &mut save => panic!("recording owns priority"),
            _ = std::future::ready(()) => {}
        }
        protected(&pool, true).await;
        assert!(PUBLICATION.try_lock().is_ok());
        assert!(!file.exists());
        drop(live);
        save.await.unwrap();
        assert!(QUEUE.control(id, Action::Cancel).is_err());
        QUEUE.finish(id, Ok(()));
        let snapshot = QUEUE.snapshot();
        let job = snapshot.jobs.iter().find(|job| job.id == id).unwrap();
        assert_eq!(job.status, Status::Completed);
        assert!(job.warning.as_deref().unwrap().contains("Transcript saved"));
        assert!(job.commit_revision > 0);
        QUEUE.control(id, Action::Dismiss).unwrap();
        protected(&pool, false).await;
        assert_eq!(std::fs::read_to_string(&metadata).unwrap(), "malformed");
        let data: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        assert_eq!(data["segments"][0]["speaker"], "You");
        assert_eq!(data["segments"][1]["speaker"], "Avery");
        assert_eq!(data["segments"][0]["capture_source"], "mic");
        assert_eq!(data["segments"][1]["capture_source"], "system");
        assert_eq!(data["segments"][1]["speaker_edited"], true);
        let writes: Vec<String> = sqlx::query_scalar("SELECT id FROM writes ORDER BY id")
            .fetch_all(&pool)
            .await
            .unwrap();
        assert_eq!(writes, ["mic", "remote"]);
    }

    #[tokio::test]
    async fn retranscription_queue_save_once_after_preemption_preserves_labels_and_unrelated_edits()
    {
        let (pool, queue, mut target) = fixture().await;
        let start = target.created_at;
        let mut rows = rows();
        let live = queue.reserve_recording();
        assert!(
            !replace(&queue, "job", &pool, &mut target, start, &mut rows)
                .await
                .unwrap()
        );
        protected(&pool, true).await;
        drop(live);
        queue.turn("job").await.unwrap();
        assert!(replace(&queue, "job", &pool, &mut target, start, &mut rows)
            .await
            .unwrap());
        queue.saved("job", None);
        assert!(queue.control("job", Action::Cancel).is_err());
        assert!(replace(&queue, "job", &pool, &mut target, start, &mut rows)
            .await
            .is_err());
        queue.finish("job", Ok(()));
        assert_eq!(queue.snapshot().jobs[0].status, Status::Completed);
        let labels: Vec<(String, String)> =
            sqlx::query_as("SELECT id, speaker FROM transcripts WHERE meeting_id='a' ORDER BY id")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(
            labels,
            vec![
                ("mic".into(), "You".into()),
                ("remote".into(), "Avery".into())
            ]
        );
        protected(&pool, false).await;
    }

    #[tokio::test]
    async fn retranscription_queue_cancel_empty_and_insertion_error_roll_back_protected_rows() {
        let (pool, queue, mut target) = fixture().await;
        let start = target.created_at - chrono::Duration::seconds(5);
        assert!(replace(&queue, "job", &pool, &mut target, start, &mut [])
            .await
            .is_err());
        let mut conflict = rows();
        conflict[1].id = "other".into();
        assert!(
            replace(&queue, "job", &pool, &mut target, start, &mut conflict)
                .await
                .is_err()
        );
        protected(&pool, true).await;
        queue.control("job", Action::Cancel).unwrap();
        assert!(
            !replace(&queue, "job", &pool, &mut target, start, &mut rows())
                .await
                .unwrap()
        );
        let mut db = pool.acquire().await.unwrap();
        target.verify(&mut db).await.unwrap();
        drop(db);
        protected(&pool, true).await;
    }

    #[tokio::test]
    async fn retranscription_queue_pause_or_cancel_after_the_last_insert_rolls_back_before_commit()
    {
        use sqlx::sqlite::SqliteOperation;
        use std::sync::Arc;

        // Use the SQLite worker's own notification to win the race exactly
        // after both replacement rows have been inserted, before claim_save.
        // The reader outside this transaction must still see the original rows.
        for action in [Action::Pause, Action::Cancel] {
            let (pool, queue, mut target) = fixture().await;
            let queue = Arc::new(queue);
            let control = queue.clone();
            let mut count = 0;
            {
                let mut conn = pool.acquire().await.unwrap();
                conn.lock_handle()
                    .await
                    .unwrap()
                    .set_update_hook(move |event| {
                        if event.table == "transcripts"
                            && event.operation == SqliteOperation::Insert
                        {
                            count += 1;
                            if count == 2 {
                                control.control("job", action).unwrap();
                            }
                        }
                    });
            }
            let start = target.created_at - chrono::Duration::seconds(15);
            let mut replacement = rows();
            let outcome = replace(&queue, "job", &pool, &mut target, start, &mut replacement).await;
            protected(&pool, true).await;
            let mut conn = pool.acquire().await.unwrap();
            target.verify(&mut conn).await.unwrap();
            drop(conn);
            assert_eq!(queue.snapshot().jobs[0].commit_revision, 0);
            if matches!(action, Action::Pause) {
                assert!(!outcome.unwrap());
                queue.control("job", Action::Resume).unwrap();
                queue.turn("job").await.unwrap();
                assert!(
                    replace(&queue, "job", &pool, &mut target, start, &mut replacement)
                        .await
                        .unwrap()
                );
                queue.saved("job", None);
                queue.finish("job", Ok(()));
                assert_eq!(queue.snapshot().jobs[0].status, Status::Completed);
                protected(&pool, false).await;
            } else {
                let error = outcome.unwrap_err().to_string();
                assert!(error.contains("cancelled"));
                queue.finish("job", Err(error));
                assert_eq!(queue.snapshot().jobs[0].status, Status::Cancelled);
                protected(&pool, true).await;
            }
        }
    }

    #[tokio::test]
    async fn retranscription_queue_speaker_publication_detects_edits_after_asr() {
        use crate::audio::retranscription::{speakers::Pass, LIVE_TEST, PUBLICATION, QUEUE};
        let _test = LIVE_TEST.lock().await;
        let (pool, _, mut target) = fixture().await;
        let id = "speaker-conflict";
        QUEUE
            .add(id.into(), "a".into(), "first".into(), Kind::PostCall)
            .unwrap();
        QUEUE.turn(id).await.unwrap();
        let start = target.created_at - chrono::Duration::seconds(15);
        assert!(replace(&QUEUE, id, &pool, &mut target, start, &mut rows())
            .await
            .unwrap());
        QUEUE.saved(id, None);
        let pass = Pass::new(id, &target);
        // Verify against the committed text and corrected recording start,
        // then simulate a user edit while the speaker model was running.
        let mut db = pool.acquire().await.unwrap();
        target.verify(&mut db).await.unwrap();
        drop(db);
        sqlx::query("UPDATE transcripts SET speaker = 'Edited' WHERE id = 'remote'")
            .execute(&pool)
            .await
            .unwrap();
        let Err(error) = pass.publish(&pool).await else {
            panic!("changed speaker would be overwritten")
        };
        assert!(error.contains("changed"));
        assert!(PUBLICATION.try_lock().is_ok());
        assert!(crate::diarization::try_operation_guard().is_ok());
        QUEUE.finish(id, Err(error));
        let snapshot = QUEUE.snapshot();
        let job = snapshot.jobs.iter().find(|job| job.id == id).unwrap();
        assert!(job.transcript_saved && job.status == Status::Failed);
        QUEUE.control(id, Action::Dismiss).unwrap();
        let remote: (String, String) =
            sqlx::query_as("SELECT transcript, speaker FROM transcripts WHERE id = 'remote'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(remote, ("new remote".into(), "Edited".into()));
        protected(&pool, false).await;
    }

    #[tokio::test]
    async fn retranscription_queue_rejects_changed_transcript_folder_and_deleted_meeting() {
        let (pool, queue, mut target) = fixture().await;
        let start = target.created_at;
        assert!(Target::capture(&pool, "a".into(), "folder-B".into())
            .await
            .is_err());
        sqlx::query("UPDATE transcripts SET speaker='Edited' WHERE id='old'")
            .execute(&pool)
            .await
            .unwrap();
        assert!(
            replace(&queue, "job", &pool, &mut target, start, &mut rows())
                .await
                .is_err()
        );
        let label: String = sqlx::query_scalar("SELECT speaker FROM transcripts WHERE id='old'")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(label, "Edited");
        sqlx::raw_sql(
            "DELETE FROM transcripts WHERE meeting_id='a'; DELETE FROM meetings WHERE id='a'",
        )
        .execute(&pool)
        .await
        .unwrap();
        assert!(
            replace(&queue, "job", &pool, &mut target, start, &mut rows())
                .await
                .is_err()
        );
        let count: i64 =
            sqlx::query_scalar("SELECT count(*) FROM transcripts WHERE meeting_id='a'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(count, 0);
        protected(&pool, false).await;
    }
}
