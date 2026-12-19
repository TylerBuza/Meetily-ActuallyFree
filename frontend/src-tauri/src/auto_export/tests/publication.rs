use super::*;

/// Exercise the actual busy timeout, with one pool slot for the exporter and
/// an independent SQLite connection for Stop. A checkout leak blocks the
/// first pool; a writer lock also blocks the independent save.
#[tokio::test]
async fn stalled_publication_outlasts_sqlite_timeout_without_blocking_stop_edits_delete_or_disable()
{
    async fn run(stage: Stage) {
        let db = tempfile::NamedTempFile::new().unwrap().into_temp_path();
        let path = db.to_str().unwrap();
        let f = Arc::new(Fixture::open(path, 1).await);
        let independent = SqlitePool::connect(path).await.unwrap();
        let busy_ms: i64 = sqlx::query_scalar("PRAGMA busy_timeout")
            .fetch_one(&independent)
            .await
            .unwrap();
        assert_eq!(busy_ms, 5_000);
        f.enable(f.folder.path()).await;
        let grant = queue::config(&f.pool).await.unwrap().grant_id.unwrap();
        let id = f.save("Publishing").await;
        let remove = f.save("Remove me").await;
        let job = f.ready().await;
        let hold = f.block(stage);
        let mut worker = tokio::spawn({
            let f = f.clone();
            let job = job.clone();
            async move { f.finish(&job, "# Issued").await }
        });
        hold.wait().await;

        let saved = timeout(Duration::from_secs(3), async {
            let saved = Fixture::save_to(&independent, "Concurrent Stop").await;
            assert!(Meetings::update_meeting_title(&f.pool, &id, "Updated")
                .await
                .unwrap());
            f.complete(&id, json!({"markdown":"New summary"})).await;
            Meetings::delete_meeting(&f.pool, &remove)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(f.settings().await.pending, 2);
            f.disable().await;
            assert!(!f.settings().await.enabled);
            assert!(Directory::load(&f.service.data, &grant).is_err());
            f.idle().await;
            saved
        })
        .await
        .expect("the stalled export must hold neither the SQLite writer nor a connection");
        // Keep the simulated slow device stalled past a real SQLite lock timeout.
        // Only the operation past the last authorization check can finish.
        let delay = Duration::from_millis(busy_ms as u64 + 600);
        assert!(timeout(delay, &mut worker).await.is_err());
        hold.release();
        assert!(matches!(worker.await.unwrap(), Reply::Superseded));
        assert!(matches!(
            f.finish(&job, "# Duplicate").await,
            Reply::Superseded
        ));
        independent.close().await;
        f.pool.close().await;

        let reopened = DatabaseManager::new(path, "").await.unwrap();
        let pool = reopened.pool();
        let settings = f.service.settings(pool).await.unwrap();
        assert!(!settings.enabled && settings.folder.is_none());
        assert_eq!((settings.pending, settings.failed), (0, 0));
        assert!(matches!(
            f.service.claim(pool, true).await.unwrap(),
            Reply::Idle
        ));
        let stored: (i64, i64, i64, i64, i64, i64) = sqlx::query_as(
            "SELECT (SELECT count(*) FROM transcripts WHERE meeting_id = ?),
                    (SELECT count(*) FROM meetings WHERE id = ? AND title = 'Updated'),
                    (SELECT count(*) FROM meetings WHERE id = ?),
                    (SELECT count(*) FROM auto_export_jobs),
                    (SELECT count(*) FROM auto_export_files),
                    (SELECT count(*) FROM auto_export_files WHERE digest <> '' AND pending_digest IS NULL)",
        ).bind(&saved).bind(&id).bind(&remove).fetch_one(pool).await.unwrap();
        let files = i64::from(stage == Stage::Issued);
        assert_eq!(stored, (3, 1, 0, 0, files, files));
        assert_eq!(
            Summaries::get_summary_data(pool, &id)
                .await
                .unwrap()
                .unwrap()
                .result
                .unwrap(),
            json!({"markdown":"New summary"}).to_string()
        );
        if stage == Stage::Issued {
            assert_eq!(f.paths().len(), 1);
            assert_eq!(fs::read_to_string(&f.paths()[0]).unwrap(), "# Issued");
        } else {
            assert!(f.paths().is_empty());
        }
        reopened.cleanup().await.unwrap();
    }
    tokio::join!(run(Stage::Sync), run(Stage::Verify), run(Stage::Issued));
}

#[tokio::test]
async fn a_cancelled_caller_cannot_let_an_older_rename_overtake_a_fresh_edit() {
    let db = tempfile::NamedTempFile::new().unwrap().into_temp_path();
    let database = db.to_str().unwrap();
    let f = Arc::new(Fixture::open(database, 1).await);
    f.enable(f.folder.path()).await;
    let id = f.save("Initial").await;
    assert!(matches!(
        f.finish(&f.ready().await, "# Initial").await,
        Reply::Saved
    ));
    let path = f.paths().pop().unwrap();
    f.complete(&id, json!({"markdown":"Old"})).await;
    let old = f.ready().await;
    let hold = f.block(Stage::Issued);
    let caller = tokio::spawn({
        let f = f.clone();
        let old = old.clone();
        async move { f.finish(&old, "# Old").await }
    });
    hold.wait().await;
    caller.abort();
    assert!(matches!(caller.await, Err(error) if error.is_cancelled()));
    assert!(f.service.writer.try_lock().is_err());
    f.complete(&id, json!({"markdown":"Latest"})).await;
    // A replacement WebView waits before allocating the next document. The
    // durable job already describes the edit, even while the device is stuck.
    let fresh = f.service.claim(&f.pool, true);
    tokio::pin!(fresh);
    assert!(timeout(Duration::from_millis(50), &mut fresh)
        .await
        .is_err());
    let queued: bool = sqlx::query_scalar(
        "SELECT state = 'queued' AND ticket IS NULL FROM auto_export_jobs WHERE meeting_id = ?",
    )
    .bind(&id)
    .fetch_one(&f.pool)
    .await
    .unwrap();
    assert!(queued);
    hold.release();
    let next = serde_json::to_value(fresh.await.unwrap()).unwrap();
    let latest = &next["job"];
    assert_ne!(latest["ticket"], old["ticket"]);
    assert_eq!(latest["summary"]["markdown"], "Latest");
    assert!(matches!(f.finish(latest, "# Latest").await, Reply::Saved));
    assert!(matches!(f.finish(&old, "# Old").await, Reply::Superseded));
    f.pool.close().await;
    let reopened = DatabaseManager::new(database, "").await.unwrap();
    let saved: bool = sqlx::query_scalar(
        "SELECT j.state = 'saved' AND j.ticket IS NULL AND f.pending_digest IS NULL
         FROM auto_export_jobs j JOIN auto_export_files f USING(meeting_id) WHERE meeting_id = ?",
    )
    .bind(&id)
    .fetch_one(reopened.pool())
    .await
    .unwrap();
    assert!(saved);
    assert_eq!(fs::read_to_string(&path).unwrap(), "# Latest");
    assert_eq!(f.paths(), [path]);
    assert_eq!(
        f.service.settings(reopened.pool()).await.unwrap().pending,
        0
    );
    reopened.cleanup().await.unwrap();
}

#[tokio::test]
async fn losing_the_local_grant_during_final_verification_preserves_the_last_document() {
    let f = Fixture::new().await;
    f.enable(f.folder.path()).await;
    let grant = queue::config(&f.pool).await.unwrap().grant_id.unwrap();
    let id = f.save("Saved").await;
    assert!(matches!(
        f.finish(&f.ready().await, "# Saved").await,
        Reply::Saved
    ));
    let path = f.paths().pop().unwrap();
    f.complete(&id, json!({"markdown":"New summary"})).await;
    let job = f.ready().await;
    let hold = f.block(Stage::Verify);
    let (result, ()) = tokio::join!(f.finish(&job, "# Unapproved"), async {
        hold.wait().await;
        Directory::revoke(&f.service.data, &grant);
        hold.release();
    });
    assert!(matches!(
        result,
        Reply::Failed {
            reason: Error::Folder
        }
    ));
    assert_eq!(fs::read_to_string(&path).unwrap(), "# Saved");
    assert_eq!(f.paths(), [path]);
    let unchanged: bool =
        sqlx::query_scalar("SELECT digest <> '' AND pending_digest IS NULL FROM auto_export_files")
            .fetch_one(&f.pool)
            .await
            .unwrap();
    assert!(unchanged);
    assert!(f.settings().await.folder.is_none());
    f.disable().await;
    f.idle().await;
}

#[tokio::test]
async fn deleting_an_active_meeting_never_recreates_its_receipt_or_job() {
    for stage in [Stage::Verify, Stage::Issued] {
        let f = Fixture::new().await;
        f.enable(f.folder.path()).await;
        let id = f.save("Temporary").await;
        let job = f.ready().await;
        let hold = f.block(stage);
        let (result, ()) = tokio::join!(f.finish(&job, "# Issued"), async {
            hold.wait().await;
            Meetings::delete_meeting(&f.pool, &id)
                .await
                .unwrap()
                .unwrap();
            hold.release();
        });
        assert!(matches!(result, Reply::Superseded));
        assert_eq!(f.paths().len(), usize::from(stage == Stage::Issued));
        let count: i64 = sqlx::query_scalar(
            "SELECT (SELECT count(*) FROM auto_export_files) + (SELECT count(*) FROM auto_export_jobs)",
        ).fetch_one(&f.pool).await.unwrap();
        assert_eq!(count, 0);
        f.idle().await;
    }
}

#[tokio::test]
async fn lost_acknowledgement_recovers_only_the_exact_published_file_after_reopen() {
    for edited in [false, true] {
        let db = tempfile::NamedTempFile::new().unwrap().into_temp_path();
        let path = db.to_str().unwrap();
        let mut f = Fixture::open(path, 1).await;
        f.enable(f.folder.path()).await;
        let id = f.save("Original").await;
        assert!(matches!(
            f.finish(&f.ready().await, "# Original").await,
            Reply::Saved
        ));
        let target = f.paths().pop().unwrap();
        f.complete(&id, json!({"markdown":"Published"})).await;
        let job = f.ready().await;
        let hold = f.block(Stage::Published);
        let (result, ()) = tokio::join!(
            f.service.finish(
                &f.pool,
                job["ticket"].as_str().unwrap(),
                Ok(b"# Published".to_vec())
            ),
            async {
                hold.wait().await;
                assert_eq!(fs::read_to_string(&target).unwrap(), "# Published");
                // Shutdown can close the last connection with the new file in
                // place but the receipt and job still awaiting confirmation.
                timeout(Duration::from_secs(2), f.pool.close())
                    .await
                    .unwrap();
                hold.release();
            }
        );
        assert!(matches!(result, Err(Error::Database)));
        if edited {
            fs::write(&target, "# My changes").unwrap();
        }
        let reopened = DatabaseManager::new(path, "").await.unwrap();
        f.pool = reopened.pool().clone();
        let pending: (String, String) =
            sqlx::query_as("SELECT digest, pending_digest FROM auto_export_files")
                .fetch_one(&f.pool)
                .await
                .unwrap();
        assert_ne!(pending.0, pending.1);
        let next = serde_json::to_value(queue::next(&f.pool, true).await.unwrap()).unwrap();
        let job = &next["job"];
        assert_eq!(job["meeting"]["id"], id);
        let reply = f.finish(job, "# Recovered").await;
        if edited {
            assert!(matches!(
                reply,
                Reply::Failed {
                    reason: Error::Conflict
                }
            ));
            assert_eq!(fs::read_to_string(&target).unwrap(), "# My changes");
        } else {
            assert!(matches!(reply, Reply::Saved));
            assert_eq!(fs::read_to_string(&target).unwrap(), "# Recovered");
            let confirmed: bool = sqlx::query_scalar(
                "SELECT digest <> '' AND pending_digest IS NULL FROM auto_export_files",
            )
            .fetch_one(&f.pool)
            .await
            .unwrap();
            assert!(confirmed);
        }
        assert_eq!(f.paths(), [target]);
        reopened.cleanup().await.unwrap();
    }
}

#[tokio::test]
async fn disabling_during_a_folder_probe_revokes_both_choices_and_cannot_be_undone_by_late_success()
{
    let f = Fixture::new().await;
    f.enable(f.folder.path()).await;
    let other = tempdir().unwrap();
    let choice = f
        .service
        .choose(Directory::picked(other.path()).unwrap())
        .await;
    let hold = f.block(Stage::Grant);
    let (result, ()) = tokio::join!(
        f.service.save(
            &f.pool,
            Change {
                enabled: true,
                version: 1,
                selection: Some(choice.id),
                format: Some(Format::Markdown),
                pattern: Some("{date}".into()),
            }
        ),
        async {
            hold.wait().await;
            timeout(Duration::from_secs(2), f.disable()).await.unwrap();
            hold.release();
        }
    );
    assert!(matches!(result, Err(Error::Selection | Error::Settings)));
    assert!(!f.settings().await.enabled);
    assert_eq!(fs::read_dir(&f.service.data).unwrap().count(), 0);
    assert_eq!(fs::read_dir(other.path()).unwrap().count(), 0);
    f.save("Still disabled").await;
    f.idle().await;
}
