//! Real migrated SQLite, repository writes and local temporary folders. No
//! recordings, model, WebView, user's library or configured paths are involved.
use super::{files::Destination, queue::Reply, *};
use crate::{
    api::TranscriptSegment,
    database::manager::DatabaseManager,
    database::repositories::{
        action_item::{ActionItemsRepository, ExtractedSummary},
        meeting::MeetingsRepository as Meetings,
        summary::SummaryProcessesRepository as Summaries,
        transcript::TranscriptsRepository,
    },
};
use chrono::{DateTime, Local, Utc};
use serde_json::{json, Value};
use sqlx::sqlite::SqlitePoolOptions;
use std::{
    fs,
    path::Path,
    sync::{mpsc, Arc},
    time::Duration,
};
use tempfile::{tempdir, TempDir};
use tokio::{sync::Notify, time::timeout};

mod publication;

// Per-service barriers exercise the production worker and actual filesystem.
// A dropped test controller always releases the blocking thread, even on panic.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Stage {
    Grant,
    Sync,
    Verify,
    Issued,
    Published,
}

pub(super) struct Pause {
    stage: Stage,
    entered: Arc<Notify>,
    resume: mpsc::Receiver<()>,
}

pub(super) fn pause_at(pause: &Option<Pause>, stage: Stage) {
    if let Some(pause) = pause.as_ref().filter(|p| p.stage == stage) {
        pause.entered.notify_one();
        if let Err(mpsc::RecvTimeoutError::Timeout) =
            pause.resume.recv_timeout(Duration::from_secs(20))
        {
            panic!("test failed to release {stage:?}");
        }
    }
}

struct Blocked {
    entered: Arc<Notify>,
    resume: mpsc::Sender<()>,
}

impl Blocked {
    async fn wait(&self) {
        timeout(Duration::from_secs(5), self.entered.notified())
            .await
            .unwrap();
    }

    fn release(self) {
        self.resume.send(()).unwrap();
    }
}

struct Fixture {
    pool: SqlitePool,
    changed: Arc<Notify>,
    service: AutoExport,
    folder: TempDir,
    _data: TempDir,
}

fn start() -> DateTime<Utc> {
    "2026-09-14T14:30:05Z".parse().unwrap()
}

impl Fixture {
    fn block(&self, stage: Stage) -> Blocked {
        let entered = Arc::new(Notify::new());
        let (resume, receiver) = mpsc::channel();
        *self.service.pause.lock().unwrap() = Some(Pause {
            stage,
            entered: entered.clone(),
            resume: receiver,
        });
        Blocked { entered, resume }
    }

    async fn new() -> Self {
        Self::open("sqlite::memory:", 1).await
    }

    async fn open(database: &str, connections: u32) -> Self {
        let changed = Arc::new(Notify::new());
        let signal = changed.clone();
        let pool = SqlitePoolOptions::new()
            .max_connections(connections)
            .after_connect(move |conn, _| Box::pin(install_hooks(conn, signal.clone())))
            .connect(database)
            .await
            .unwrap();
        sqlx::migrate!("./migrations").run(&pool).await.unwrap();
        let data = tempdir().unwrap();
        let service = AutoExport::new(data.path().to_owned());
        Self {
            pool,
            changed,
            service,
            folder: tempdir().unwrap(),
            _data: data,
        }
    }

    async fn settings(&self) -> Settings {
        self.service.settings(&self.pool).await.unwrap()
    }

    async fn enable(&self, folder: &Path) {
        let selected = self
            .service
            .choose(Directory::picked(folder).unwrap())
            .await;
        self.service
            .save(
                &self.pool,
                Change {
                    enabled: true,
                    version: self.settings().await.version,
                    selection: Some(selected.id),
                    pattern: Some("Notes {date} {time} {title} Final".into()),
                    format: Some(Format::Markdown),
                },
            )
            .await
            .unwrap();
    }

    async fn save(&self, title: &str) -> String {
        Self::save_to(&self.pool, title).await
    }

    async fn save_to(pool: &SqlitePool, title: &str) -> String {
        let turns = [
            (11.5, "Guest", "Second"),
            (0., "You", "First"),
            (11.5, "You + Ana", "Last"),
        ]
        .map(|(time, speaker, text)| {
            // Use the same IPC shape as Stop, including its optional labels.
            serde_json::from_value::<TranscriptSegment>(json!({
                "id": text, "timestamp": "fixture", "text": text, "speaker": speaker,
                "audio_start_time": time, "audio_end_time": time + 2., "duration": 2.,
            }))
            .unwrap()
        });
        TranscriptsRepository::save_transcript(
            pool,
            title,
            &turns,
            Some("private-path".into()),
            Some(start()),
            None,
        )
        .await
        .unwrap()
        .meeting_id
    }

    async fn disable(&self) {
        self.service
            .save(
                &self.pool,
                Change {
                    enabled: false,
                    version: self.settings().await.version,
                    selection: None,
                    format: None,
                    pattern: None,
                },
            )
            .await
            .unwrap();
    }

    async fn ready(&self) -> Value {
        let next =
            serde_json::to_value(self.service.claim(&self.pool, false).await.unwrap()).unwrap();
        assert_eq!(next["state"], "ready", "{next}");
        next["job"].clone()
    }

    async fn finish(&self, job: &Value, text: &str) -> Reply {
        self.service
            .finish(
                &self.pool,
                job["ticket"].as_str().unwrap(),
                Ok(text.as_bytes().to_vec()),
            )
            .await
            .unwrap()
    }

    async fn idle(&self) {
        assert!(matches!(
            self.service.claim(&self.pool, false).await.unwrap(),
            Reply::Idle
        ));
    }

    async fn complete(&self, id: &str, result: Value) {
        Summaries::create_or_reset_process(&self.pool, id, "generation")
            .await
            .unwrap();
        assert!(Summaries::update_process_completed(
            &self.pool,
            id,
            "generation",
            &result,
            Some("Generated title"),
            1,
            2.,
        )
        .await
        .unwrap());
    }

    async fn extract(&self, id: &str) {
        let version = Summaries::get_summary_data(&self.pool, id)
            .await
            .unwrap()
            .unwrap()
            .action_version()
            .unwrap();
        assert!(ActionItemsRepository::sync_ai(
            &self.pool,
            id,
            vec![],
            "fingerprint",
            &version,
            Some(ExtractedSummary {
                markdown: "Visible".into(),
                original_markdown: "Hidden".into()
            }),
        )
        .await
        .unwrap());
    }

    fn paths(&self) -> Vec<PathBuf> {
        fs::read_dir(self.folder.path())
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect()
    }
}

#[tokio::test]
async fn opt_in_requires_the_current_picker_choice_and_never_backfills_on_startup() {
    let f = Fixture::new().await;
    let id = f.save("Historical").await;
    f.complete(&id, json!({"markdown":"Original"})).await;
    let initial = f.settings().await;
    assert!(!initial.enabled && initial.folder.is_none());
    assert_eq!(initial.pending, 0);
    assert!(serde_json::from_value::<Change>(json!({
        "version":0, "enabled":true, "folder":"/outside", "format":"markdown"
    }))
    .is_err());
    let change = |selection| Change {
        enabled: true,
        version: 0,
        selection,
        format: Some(Format::Markdown),
        pattern: Some("{date}".into()),
    };
    let first = f
        .service
        .choose(Directory::picked(f.folder.path()).unwrap())
        .await;
    f.service
        .choose(Directory::picked(f.folder.path()).unwrap())
        .await;
    for id in [None, Some(first.id), Some(Uuid::new_v4())] {
        assert_eq!(
            f.service.save(&f.pool, change(id)).await,
            Err(Error::Selection)
        );
    }
    f.enable(f.folder.path()).await;
    assert_eq!(
        f.service.save(&f.pool, change(None)).await,
        Err(Error::Settings)
    );
    f.extract(&id).await;
    Meetings::repair_recording_start(&f.pool, &id, start() + chrono::Duration::hours(1))
        .await
        .unwrap();
    sqlx::query("UPDATE transcripts SET speaker = 'Renamed contact'")
        .execute(&f.pool)
        .await
        .unwrap();
    f.idle().await;
    assert!(f.paths().is_empty());
    assert!(Summaries::update_meeting_summary(
        &f.pool,
        &id,
        &json!({"markdown":"User edit"}),
        true
    )
    .await
    .unwrap());
    let job = f.ready().await;
    assert_eq!(job["summary"]["markdown"], "User edit");
    assert_eq!(job["meeting"]["id"], id);
}

#[tokio::test]
async fn reopening_keeps_consent_but_copying_a_database_discards_grants_jobs_and_receipts() {
    let data = tempdir().unwrap();
    let legacy = data.path().join("source.db");
    let fresh = data.path().join("import.sqlite");
    let legacy = legacy.to_str().unwrap();
    let fresh = fresh.to_str().unwrap();
    let original = DatabaseManager::new(legacy, fresh).await.unwrap();
    sqlx::raw_sql(
        "UPDATE auto_export_settings SET grant_id = 'fixture';
         INSERT INTO meetings (id, title, created_at, updated_at) VALUES ('m', 'Meeting', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
         INSERT INTO auto_export_files (meeting_id, directory_key, format, filename, digest, pending_digest)
            VALUES ('m', 'old', 'markdown', 'existing.md', 'digest', 'pending');"
    ).execute(original.pool()).await.unwrap();
    original.cleanup().await.unwrap();
    let reopened = DatabaseManager::new(legacy, fresh).await.unwrap();
    assert!(queue::config(reopened.pool())
        .await
        .unwrap()
        .grant_id
        .is_some());
    assert!(matches!(
        queue::next(reopened.pool(), true).await.unwrap(),
        Reply::Ready { .. }
    ));
    sqlx::query(
        "CREATE TRIGGER fail_reset BEFORE UPDATE OF grant_id ON auto_export_settings
         WHEN NEW.grant_id IS NULL BEGIN SELECT RAISE(ABORT, 'fixture'); END",
    )
    .execute(reopened.pool())
    .await
    .unwrap();
    reopened.cleanup().await.unwrap();
    assert!(DatabaseManager::new(fresh, legacy).await.is_err());
    assert!(!Path::new(fresh).exists());
    let original = DatabaseManager::new(legacy, fresh).await.unwrap();
    assert!(queue::config(original.pool())
        .await
        .unwrap()
        .grant_id
        .is_some());
    sqlx::query("DROP TRIGGER fail_reset")
        .execute(original.pool())
        .await
        .unwrap();
    original.cleanup().await.unwrap();
    let imported = DatabaseManager::new(fresh, legacy).await.unwrap();
    // Closing the staged copy must also release every sidecar before rename.
    // The published database can be reopened without the old staging path.
    imported.cleanup().await.unwrap();
    let imported = DatabaseManager::new(fresh, legacy).await.unwrap();
    assert!(queue::config(imported.pool())
        .await
        .unwrap()
        .grant_id
        .is_none());
    let counts: (i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM meetings), (SELECT count(*) FROM auto_export_jobs),
                (SELECT count(*) FROM auto_export_files)",
    )
    .fetch_one(imported.pool())
    .await
    .unwrap();
    assert_eq!(counts, (1, 0, 0));
    imported.cleanup().await.unwrap();
}

#[tokio::test]
async fn recording_summary_extraction_relabel_and_regeneration_share_one_stable_document() {
    let f = Fixture::new().await;
    f.enable(f.folder.path()).await;
    let id = f.save("New Meeting").await;
    assert_eq!(f.settings().await.pending, 1);
    let first = f.ready().await;
    assert!(!first.to_string().contains("private-path"));
    assert_eq!(first["format"], "markdown");
    assert_eq!(first["meeting"]["duration_seconds"], 13.5);
    assert_eq!(first["summary"], Value::Null);
    assert_eq!(first["transcripts"][0]["text"], "First");
    assert_eq!(first["transcripts"][1]["text"], "Second");
    assert_eq!(first["transcripts"][2]["speaker"], "You + Ana");
    f.idle().await;
    assert!(matches!(f.finish(&first, "# First").await, Reply::Saved));
    assert!(matches!(
        f.finish(&first, "# Duplicate").await,
        Reply::Superseded
    ));
    let path = f.paths().pop().unwrap();
    let local = start().with_timezone(&Local);
    let prefix = format!(
        "Notes {} New Meeting Final~",
        local.format("%Y-%m-%d %H-%M-%S")
    );
    assert!(path
        .file_name()
        .unwrap()
        .to_str()
        .unwrap()
        .starts_with(&prefix));
    assert_eq!(path.extension().unwrap(), "md");

    f.complete(&id, json!({"markdown":"Latest", "english_cache":"Hidden"}))
        .await;
    let generated = f.ready().await;
    assert_eq!(generated["meeting"]["title"], "Generated title");
    assert_eq!(generated["summary"], json!({"markdown":"Latest"}));
    f.extract(&id).await;
    assert!(matches!(
        f.finish(&generated, "# Outdated").await,
        Reply::Superseded
    ));
    sqlx::query("UPDATE transcripts SET speaker = 'Guest + Ana'")
        .execute(&f.pool)
        .await
        .unwrap();
    let updated = f.ready().await;
    assert_eq!(updated["summary"], json!({"markdown":"Visible"}));
    assert_eq!(updated["transcripts"][0]["speaker"], "Guest + Ana");
    assert!(matches!(
        f.finish(&updated, "# Updated").await,
        Reply::Saved
    ));

    Summaries::create_or_reset_process(&f.pool, &id, "again")
        .await
        .unwrap();
    assert!(!Summaries::update_process_completed(
        &f.pool,
        &id,
        "stale",
        &json!("discard"),
        None,
        1,
        1.
    )
    .await
    .unwrap());
    assert!(
        Summaries::finish_unsuccessful(&f.pool, &id, Some("again"), Some("failure"))
            .await
            .unwrap()
    );
    f.idle().await;
    f.complete(&id, json!({"markdown":"Regenerated"})).await;
    let regenerated = f.ready().await;
    assert_eq!(regenerated["summary"]["markdown"], "Regenerated");
    assert!(matches!(
        f.finish(&regenerated, "# Regenerated").await,
        Reply::Saved
    ));
    assert_eq!(f.paths(), vec![path.clone()]);
    assert_eq!(fs::read_to_string(path).unwrap(), "# Regenerated");
    f.idle().await;
}

#[tokio::test]
async fn retranscription_rollback_is_invisible_and_only_committed_changes_wake_the_worker() {
    let f = Fixture::new().await;
    let id = f.save("Existing").await;
    f.enable(f.folder.path()).await;
    let notified = || tokio::time::timeout(Duration::from_secs(1), f.changed.notified());
    notified().await.unwrap(); // configuration
    for commit in [false, true] {
        let mut tx = f.pool.begin().await.unwrap();
        sqlx::query("DELETE FROM transcripts WHERE meeting_id = ?")
            .bind(&id)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO transcripts (id, meeting_id, transcript, timestamp)
                     VALUES ('replacement', ?, 'Revised', '12:00')",
        )
        .bind(&id)
        .execute(&mut *tx)
        .await
        .unwrap();
        if commit {
            tx.commit().await.unwrap();
            notified().await.unwrap();
        } else {
            tx.rollback().await.unwrap();
            f.idle().await;
            assert!(
                tokio::time::timeout(Duration::from_millis(20), f.changed.notified())
                    .await
                    .is_err()
            );
        }
    }
    let replacement = f.ready().await;
    assert_eq!(replacement["transcripts"].as_array().unwrap().len(), 1);
    assert_eq!(replacement["transcripts"][0]["text"], "Revised");
    assert!(matches!(
        f.finish(&replacement, "# Revised").await,
        Reply::Saved
    ));
    notified().await.unwrap();
    f.idle().await;
    assert!(
        tokio::time::timeout(Duration::from_millis(20), f.changed.notified())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn removing_the_last_turn_enrolls_an_old_meeting_but_deleting_the_parent_cancels_it() {
    let f = Fixture::new().await;
    let id = f.save("Historical recording").await;
    f.enable(f.folder.path()).await;
    // Also exercise a successful replacement with no recognized speech.
    sqlx::query("DELETE FROM transcripts WHERE meeting_id = ?")
        .bind(&id)
        .execute(&f.pool)
        .await
        .unwrap();
    let empty = f.ready().await;
    assert_eq!(empty["transcripts"], json!([]));
    assert_eq!(empty["meeting"]["duration_seconds"], Value::Null);
    sqlx::query("DELETE FROM meetings WHERE id = ?")
        .bind(&id)
        .execute(&f.pool)
        .await
        .unwrap();
    assert!(matches!(
        f.finish(&empty, "# Deleted").await,
        Reply::Superseded
    ));
    f.idle().await;
    let id = f.save("Cascade").await;
    sqlx::query("DELETE FROM meetings WHERE id = ?")
        .bind(&id)
        .execute(&f.pool)
        .await
        .unwrap();
    f.idle().await;
    assert!(f.paths().is_empty());
}

#[tokio::test]
async fn only_one_claim_and_one_completion_win_and_format_changes_reject_old_bytes() {
    // Race actual independent SQLite connections, including their own hooks.
    let db = tempfile::NamedTempFile::new().unwrap().into_temp_path();
    let f = Fixture::open(db.to_str().unwrap(), 4).await;
    let (first, second) = tokio::join!(f.pool.acquire(), f.pool.acquire());
    drop((first.unwrap(), second.unwrap()));
    f.enable(f.folder.path()).await;
    let id = f.save("Team").await;
    f.save("Another").await;
    let (a, b) = tokio::join!(queue::next(&f.pool, false), queue::next(&f.pool, false));
    let old = match (a.unwrap(), b.unwrap()) {
        (Reply::Ready { job }, Reply::Idle) | (Reply::Idle, Reply::Ready { job }) => {
            serde_json::to_value(job).unwrap()
        }
        _ => panic!("expected exactly one active renderer"),
    };
    assert_eq!(old["meeting"]["id"], id);
    f.service
        .save(
            &f.pool,
            Change {
                enabled: true,
                version: 1,
                selection: None,
                format: Some(Format::Txt),
                pattern: Some("Log".into()),
            },
        )
        .await
        .unwrap();
    assert!(matches!(f.finish(&old, "# Stale").await, Reply::Superseded));
    let new = f.ready().await;
    assert_eq!(new["format"], "txt");
    let (a, b) = tokio::join!(f.finish(&new, "A"), f.finish(&new, "B"));
    assert!(matches!(
        (a, b),
        (Reply::Saved, Reply::Superseded) | (Reply::Superseded, Reply::Saved)
    ));
    assert_eq!(f.paths().len(), 1);
    assert_eq!(f.paths()[0].extension().unwrap(), "txt");
    assert_eq!(f.settings().await.pending, 1);
    f.pool.close().await;
}

#[tokio::test]
async fn editing_a_rendering_meeting_yields_to_the_next_waiting_meeting() {
    let f = Fixture::new().await;
    f.enable(f.folder.path()).await;
    let first = f.save("First").await;
    let old = f.ready().await;
    let second = f.save("Second").await;
    for title in ["Editing", "Latest"] {
        Meetings::update_meeting_title(&f.pool, &first, title)
            .await
            .unwrap();
    }
    assert!(matches!(f.finish(&old, "# Old").await, Reply::Superseded));
    let next = f.ready().await;
    assert_eq!(next["meeting"]["id"], second);
    assert!(matches!(f.finish(&next, "# Second").await, Reply::Saved));
    let latest = f.ready().await;
    assert_eq!(latest["meeting"]["id"], first);
    assert_eq!(latest["meeting"]["title"], "Latest");
    assert!(matches!(f.finish(&latest, "# Latest").await, Reply::Saved));
    f.idle().await;
}

#[tokio::test]
async fn a_save_or_disable_after_staging_invalidates_the_final_rename() {
    let f = Fixture::new().await;
    f.enable(f.folder.path()).await;
    let id = f.save("First").await;
    for disable in [false, true] {
        let job = f.ready().await;
        let hold = f.block(Stage::Verify);
        let (result, ()) = tokio::join!(f.finish(&job, "# Staged"), async {
            hold.wait().await;
            assert_eq!(f.paths().len(), 1);
            if disable {
                f.disable().await;
            } else {
                Meetings::update_meeting_title(&f.pool, &id, "Second")
                    .await
                    .unwrap();
            }
            hold.release();
        });
        assert!(matches!(result, Reply::Superseded));
        assert!(f.paths().is_empty());
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM auto_export_files")
                .fetch_one(&f.pool)
                .await
                .unwrap(),
            0
        );
    }
    f.idle().await;
}

#[tokio::test]
async fn reload_folder_change_disable_and_deletion_invalidate_tickets_and_preserve_existing_files()
{
    let f = Fixture::new().await;
    f.enable(f.folder.path()).await;
    let id = f.save("First").await;
    let first = f.ready().await;
    assert!(matches!(
        f.finish(&first, "# Keep this").await,
        Reply::Saved
    ));
    let path = f.paths().pop().unwrap();
    f.save("Second").await;
    let abandoned = f.ready().await;
    let recovered =
        serde_json::to_value(queue::next(&f.pool, true).await.unwrap()).unwrap()["job"].clone();
    assert_ne!(recovered["ticket"], abandoned["ticket"]);
    assert!(matches!(
        f.finish(&abandoned, "# Abandoned").await,
        Reply::Superseded
    ));
    let other = tempdir().unwrap();
    f.enable(other.path()).await;
    assert!(matches!(
        f.finish(&recovered, "# Old choice").await,
        Reply::Superseded
    ));
    assert_eq!(f.settings().await.pending, 1);
    let current = f.ready().await;
    let grant = queue::config(&f.pool).await.unwrap().grant_id.unwrap();
    f.service
        .save(
            &f.pool,
            Change {
                enabled: false,
                version: 2,
                selection: None,
                format: None,
                pattern: None,
            },
        )
        .await
        .unwrap();
    assert!(Directory::load(&f.service.data, &grant).is_err());
    assert!(matches!(
        f.finish(&current, "# Disabled").await,
        Reply::Superseded
    ));
    assert_eq!(fs::read_dir(other.path()).unwrap().count(), 0);
    f.enable(f.folder.path()).await;
    f.idle().await;
    Meetings::update_meeting_title(&f.pool, &id, "Edited")
        .await
        .unwrap();
    let deleting = f.ready().await;
    sqlx::query("PRAGMA foreign_keys = OFF")
        .execute(&f.pool)
        .await
        .unwrap();
    Meetings::delete_meeting(&f.pool, &id)
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        f.finish(&deleting, "# Deleted").await,
        Reply::Superseded
    ));
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM auto_export_files")
            .fetch_one(&f.pool)
            .await
            .unwrap(),
        0
    );
    assert_eq!(fs::read_to_string(path).unwrap(), "# Keep this");
    f.idle().await;
}

#[tokio::test]
async fn reauthorizing_the_same_folder_keeps_participation_but_a_different_folder_does_not() {
    let f = Fixture::new().await;
    f.enable(f.folder.path()).await;
    f.save("Team").await;
    assert!(matches!(
        f.finish(&f.ready().await, "# Team").await,
        Reply::Saved
    ));
    let path = f.paths().pop().unwrap();
    f.enable(f.folder.path()).await;
    f.idle().await;
    sqlx::query("UPDATE transcripts SET speaker = 'New name'")
        .execute(&f.pool)
        .await
        .unwrap();
    assert!(matches!(
        f.finish(&f.ready().await, "# Renamed").await,
        Reply::Saved
    ));
    assert_eq!(fs::read_to_string(path).unwrap(), "# Renamed");
    let other = tempdir().unwrap();
    f.enable(other.path()).await;
    sqlx::query("UPDATE transcripts SET speaker = 'Another name'")
        .execute(&f.pool)
        .await
        .unwrap();
    f.idle().await;
    assert_eq!(fs::read_dir(other.path()).unwrap().count(), 0);
}

#[tokio::test]
async fn failures_are_durable_and_retry_never_overwrites_an_external_edit() {
    let f = Fixture::new().await;
    f.enable(f.folder.path()).await;
    let id = f.save("Original").await;
    let job = f.ready().await;
    assert!(matches!(f.finish(&job, "# First").await, Reply::Saved));
    let path = f.paths().pop().unwrap();
    fs::write(&path, "# Yours").unwrap(); // same length as the original
    Meetings::update_meeting_title(&f.pool, &id, "New title")
        .await
        .unwrap();
    let second = f.ready().await;
    assert!(matches!(
        f.finish(&second, "# New").await,
        Reply::Failed {
            reason: Error::Conflict
        }
    ));
    assert!(matches!(
        queue::next(&f.pool, true).await.unwrap(),
        Reply::Idle
    ));
    let status = f.settings().await;
    assert_eq!(status.failed, 1);
    assert_eq!(status.failure, Some(Error::Conflict));
    assert_eq!(
        status.failed_file.unwrap(),
        path.file_name().unwrap().to_str().unwrap()
    );
    assert_eq!(fs::read_to_string(&path).unwrap(), "# Yours");
    assert_eq!(f.paths().len(), 1);
    let moved = f.folder.path().join("my-own.md");
    fs::rename(&path, &moved).unwrap();
    queue::retry(&mut f.pool.acquire().await.unwrap())
        .await
        .unwrap();
    let retry = f.ready().await;
    assert!(matches!(f.finish(&retry, "# New").await, Reply::Saved));
    assert_eq!(fs::read_to_string(&path).unwrap(), "# New");
    assert_eq!(fs::read_to_string(moved).unwrap(), "# Yours");
    assert_eq!(f.settings().await.failed, 0);
}

#[tokio::test]
async fn an_unrelated_copy_with_identical_bytes_is_not_our_file() {
    let f = Fixture::new().await;
    f.enable(f.folder.path()).await;
    let id = f.save("Example").await;
    assert!(matches!(
        f.finish(&f.ready().await, "# Original").await,
        Reply::Saved
    ));
    let path = f.paths().pop().unwrap();
    let moved = f.folder.path().join("archive.md");
    fs::rename(&path, &moved).unwrap();
    fs::copy(&moved, &path).unwrap();
    Meetings::update_meeting_title(&f.pool, &id, "New title")
        .await
        .unwrap();
    assert!(matches!(
        f.finish(&f.ready().await, "# New").await,
        Reply::Failed {
            reason: Error::Conflict
        }
    ));
    assert_eq!(fs::read_to_string(path).unwrap(), "# Original");
    assert_eq!(fs::read_to_string(moved).unwrap(), "# Original");
}

#[tokio::test]
async fn corrupt_content_oversized_snapshots_and_bad_render_bytes_keep_the_good_copy() {
    let f = Fixture::new().await;
    f.enable(f.folder.path()).await;
    let id = f.save("Initial").await;
    assert!(matches!(
        f.finish(&f.ready().await, "# Good").await,
        Reply::Saved
    ));
    let path = f.paths().pop().unwrap();
    f.complete(&id, json!({"markdown":"Complete"})).await;
    sqlx::query("UPDATE summary_processes SET result = '{\"markdown\":\"incomplete'")
        .execute(&f.pool)
        .await
        .unwrap();
    assert!(matches!(
        queue::next(&f.pool, false).await.unwrap(),
        Reply::Failed {
            reason: Error::Read
        }
    ));
    f.idle().await;
    f.complete(&id, json!({"markdown":"Recovered"})).await;
    assert!(matches!(
        f.finish(&f.ready().await, "unrelated").await,
        Reply::Failed {
            reason: Error::Render
        }
    ));
    sqlx::query("UPDATE transcripts SET transcript = zeroblob(8388609) WHERE rowid = 1")
        .execute(&f.pool)
        .await
        .unwrap();
    assert!(matches!(
        queue::next(&f.pool, false).await.unwrap(),
        Reply::Failed {
            reason: Error::TooLarge
        }
    ));
    assert_eq!(fs::read_to_string(path).unwrap(), "# Good");
    assert_eq!(f.paths().len(), 1);
}

#[test]
fn patterns_are_leaf_names_and_new_writes_never_clobber_a_collision() {
    for invalid in [
        "",
        " ",
        "../bad",
        "x\\y",
        "C:foo",
        "NUL.txt",
        "{unknown}",
        "{date}{date}",
        "{date{title}}",
        "{time",
        "x\n",
        &"漢".repeat(33),
    ] {
        assert!(!files::valid_pattern(invalid), "{invalid:?}");
    }
    let folder = tempdir().unwrap();
    let destination = || Destination {
        directory: Directory::picked(folder.path()).unwrap(),
        pattern: "[前] {title} (v1)".into(),
        title: format!("../../NUL:\u{0}/{}", "漢".repeat(100)),
        created_at: start(),
        format: Format::Markdown,
        meeting_id: "../untrusted".into(),
        receipt: None,
        pause: None,
    };
    let staged = destination().prepare(b"# Export".to_vec()).unwrap();
    let first = folder.path().join(&staged.receipt.filename);
    assert_eq!(first.parent(), Some(folder.path()));
    fs::write(&first, "Existing").unwrap();
    assert_eq!(staged.publish(|| Ok(true)), Err(Error::Conflict));
    let next = destination().prepare(b"# Export".to_vec()).unwrap();
    assert!(next.receipt.filename.contains(" (2)~"));
    let forged = Destination {
        receipt: Some(files::Receipt {
            filename: format!("../{}", next.receipt.filename),
            digest: String::new(),
            pending_digest: None,
        }),
        ..destination()
    };
    assert!(matches!(
        forged.prepare(b"# Other".to_vec()),
        Err(Error::Conflict)
    ));
    assert!(next.publish(|| Ok(true)).unwrap());
    assert_eq!(fs::read_to_string(first).unwrap(), "Existing");
    assert_eq!(fs::read_dir(folder.path()).unwrap().count(), 2);
}

#[tokio::test]
async fn disconnected_folder_fails_closed_and_continues_to_other_jobs() {
    let f = Fixture::new().await;
    let selected = f.folder.path().join("selected");
    fs::create_dir(&selected).unwrap();
    f.enable(&selected).await;
    let first = f.save("Same name").await;
    let second = f.save("Same name").await;
    let moved = f.folder.path().join("moved");
    fs::rename(&selected, &moved).unwrap();
    let job = f.ready().await;
    assert_eq!(job["meeting"]["id"], first);
    assert!(matches!(
        f.finish(&job, "# Disconnected").await,
        Reply::Failed {
            reason: Error::Folder
        }
    ));
    assert!(!selected.exists());
    fs::create_dir(&selected).unwrap();
    queue::retry(&mut f.pool.acquire().await.unwrap())
        .await
        .unwrap();
    let replaced = f.ready().await;
    assert!(matches!(
        f.finish(&replaced, "# Replaced").await,
        Reply::Failed {
            reason: Error::Folder
        }
    ));
    assert_eq!(fs::read_dir(&selected).unwrap().count(), 0);
    fs::remove_dir(&selected).unwrap();
    fs::rename(&moved, &selected).unwrap();
    let job = f.ready().await;
    assert_eq!(job["meeting"]["id"], second);
    assert!(matches!(f.finish(&job, "# Second").await, Reply::Saved));
    queue::retry(&mut f.pool.acquire().await.unwrap())
        .await
        .unwrap();
    assert!(matches!(
        f.finish(&f.ready().await, "# First").await,
        Reply::Saved
    ));
    assert_eq!(fs::read_dir(selected).unwrap().count(), 2);
}

#[cfg(windows)]
#[tokio::test]
async fn locked_destination_keeps_the_confirmed_receipt_and_leaves_no_partial_files() {
    use std::os::windows::fs::OpenOptionsExt;
    let f = Fixture::new().await;
    f.enable(f.folder.path()).await;
    let id = f.save("First title").await;
    assert!(matches!(
        f.finish(&f.ready().await, "# First").await,
        Reply::Saved
    ));
    let path = f.paths().pop().unwrap();
    let held = fs::OpenOptions::new()
        .read(true)
        .share_mode(3)
        .open(&path)
        .unwrap();
    Meetings::update_meeting_title(&f.pool, &id, "Updated")
        .await
        .unwrap();
    assert!(matches!(
        f.finish(&f.ready().await, "# Second").await,
        Reply::Failed {
            reason: Error::Write
        }
    ));
    assert_eq!(fs::read_to_string(&path).unwrap(), "# First");
    assert_eq!(f.paths().len(), 1);
    drop(held);
    queue::retry(&mut f.pool.acquire().await.unwrap())
        .await
        .unwrap();
    assert!(matches!(
        f.finish(&f.ready().await, "# Second").await,
        Reply::Saved
    ));
    assert_eq!(fs::read_to_string(path).unwrap(), "# Second");
}

#[cfg(unix)]
#[tokio::test]
async fn a_symlink_at_an_owned_name_is_never_followed_or_replaced() {
    use std::os::unix::fs::symlink;
    let f = Fixture::new().await;
    f.enable(f.folder.path()).await;
    let id = f.save("First title").await;
    assert!(matches!(
        f.finish(&f.ready().await, "# First").await,
        Reply::Saved
    ));
    let path = f.paths().pop().unwrap();
    let other = tempdir().unwrap();
    let original = other.path().join("private");
    fs::rename(&path, &original).unwrap();
    symlink(&original, &path).unwrap();
    Meetings::update_meeting_title(&f.pool, &id, "Updated")
        .await
        .unwrap();
    assert!(matches!(
        f.finish(&f.ready().await, "# Second").await,
        Reply::Failed {
            reason: Error::Conflict
        }
    ));
    assert!(path.is_symlink());
    assert_eq!(fs::read_to_string(original).unwrap(), "# First");
}
