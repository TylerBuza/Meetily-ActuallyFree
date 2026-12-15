use super::*;
use crate::database::repositories::{
    action_item::{ActionItemDraft, ActionItemsRepository, ExtractedSummary},
    meeting::MeetingsRepository,
    setting::SummaryTimeout::{self, Minutes, Unlimited},
    transcript_chunk::TranscriptChunksRepository,
};
use crate::summary::commands::{
    api_cancel_summary, summary_snapshot as read_snapshot, SummaryResponse,
};
use serde_json::json;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};

async fn summary_snapshot(pool: &SqlitePool, id: String) -> Result<SummaryResponse, String> {
    read_snapshot(pool, id, false).await
}

async fn fixture() -> (SqlitePool, String) {
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await
        .unwrap();
    sqlx::migrate!("./migrations").run(&pool).await.unwrap();
    let id = uuid::Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO meetings(id, title, title_is_manual, created_at, updated_at, action_items_source)
         VALUES (?, 'Original', 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 'previous')",
    )
    .bind(&id)
    .execute(&pool)
    .await
    .unwrap();
    TranscriptChunksRepository::save_transcript_data(
        &pool,
        &id,
        "Synthetic transcript",
        "ollama",
        "test-model",
        4000,
        100,
    )
    .await
    .unwrap();
    SummaryProcessesRepository::create_or_reset_process(&pool, &id, "previous")
        .await
        .unwrap();
    sqlx::query("UPDATE summary_processes SET status = 'completed'")
        .execute(&pool)
        .await
        .unwrap();
    assert!(SummaryProcessesRepository::update_meeting_summary(
        &pool,
        &id,
        &json!({"markdown":"My edits"}),
        true,
    )
    .await
    .unwrap());
    (pool, id)
}

async fn pending(pool: &SqlitePool, id: &str) -> SummaryRun {
    pending_with(pool, id, LLMProvider::Ollama).await
}

async fn pending_with(pool: &SqlitePool, id: &str, provider: LLMProvider) -> SummaryRun {
    let run = SummaryRun::start(pool, id, &provider).await.unwrap();
    SummaryProcessesRepository::create_or_reset_process(pool, id, &run.id)
        .await
        .unwrap();
    run
}

/// Do the competing work only once the actual Custom Server adapter has
/// sent its request. Hold a partial body open until cancellation wins.
async fn stalled_http(run: &SummaryRun, compete: impl std::future::Future<Output = ()>) {
    use crate::summary::llm_client::generate_summary;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    assert!(run.policy().timeout.is_none());
    let server = async {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut bytes = [0; 1024];
        assert_ne!(socket.read(&mut bytes).await.unwrap(), 0);
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 90\r\n\r\n{")
            .await
            .unwrap();
        compete.await;
        std::future::pending::<()>().await;
    };
    tokio::select! {
        _ = server => unreachable!(),
        result = generate_summary(
            &client, &LLMProvider::CustomOpenAI, "fixture", "", "Test", "Synthetic",
            None, Some(&endpoint), None, None, None, None, None, run.policy(),
        ) => assert_eq!(result, Err(SummaryError::Cancelled)),
        _ = tokio::time::sleep(Duration::from_secs(3)) => panic!("abandoned HTTP request"),
    }
}

fn generated() -> GeneratedSummary {
    GeneratedSummary {
        data: json!({"markdown":"New notes"}),
        title: Some("New title".into()),
        chunks: 3,
        seconds: 4.5,
    }
}

async fn assert_preserved(pool: &SqlitePool, id: &str, status: &str) {
    let row = summary_snapshot(pool, id.to_owned()).await.unwrap();
    assert_eq!(row.status, status);
    assert!(row.user_edited);
    assert_eq!(row.data.unwrap()["markdown"], "My edits");
    assert_eq!(row.meeting_name.unwrap(), "Original");
    assert!(row.end.is_some());
    let marker: String =
        sqlx::query_scalar("SELECT action_items_source FROM meetings WHERE id = ?")
            .bind(id)
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(marker, "previous");
}

#[tokio::test]
async fn stop_wins_before_finish_and_old_ids_never_cancel_a_retry() {
    let (pool, id) = fixture().await;
    let first = pending(&pool, &id).await;
    assert!(SummaryRun::start(&pool, &id, &LLMProvider::Claude)
        .await
        .is_err());
    let snapshot = summary_snapshot(&pool, id.clone()).await.unwrap();
    assert_eq!(snapshot.status, "pending");
    assert!(snapshot.end.is_none());
    assert_eq!(snapshot.process_id.as_ref(), Some(&first.id));
    let old_id = snapshot.process_id.unwrap();
    assert!(api_cancel_summary(id.clone(), old_id.clone()));
    assert!(first.token.is_cancelled());
    let outcome = first.finish(&pool, Ok(generated())).await.unwrap().unwrap();
    assert_eq!(outcome, Outcome::Cancelled);
    let event = first.terminal_event(outcome);
    assert_eq!(event["meetingId"], id);
    assert_eq!(event["processId"], old_id);
    assert_eq!(event["stage"], "cancelled");
    assert!(event["data"].is_null());
    assert_eq!(first.finish(&pool, Ok(generated())).await.unwrap(), None);
    assert_preserved(&pool, &id, "cancelled").await;
    drop(first);

    let retry = pending(&pool, &id).await;
    assert!(!api_cancel_summary(id.clone(), old_id.clone()));
    assert!(!retry.token.is_cancelled());
    assert!(
        !SummaryProcessesRepository::finish_unsuccessful(&pool, &id, Some(&old_id), None)
            .await
            .unwrap()
    );
    assert!(!SummaryProcessesRepository::update_process_completed(
        &pool,
        &id,
        &old_id,
        &generated().data,
        Some("Stale"),
        1,
        1.0,
    )
    .await
    .unwrap());
    let message = "LLM API request failed: provider cancelled the account";
    assert_eq!(
        retry
            .finish(&pool, Err(SummaryError::Failed(message.into())))
            .await
            .unwrap(),
        Some(Outcome::Failed(message.into()))
    );
    assert_preserved(&pool, &id, "failed").await;
    assert_eq!(
        summary_snapshot(&pool, id).await.unwrap().error.as_deref(),
        Some(message)
    );
}

#[tokio::test]
async fn stop_loses_even_while_claimed_completion_is_waiting_for_sqlite() {
    let (pool, id) = fixture().await;
    let run = pending(&pool, &id).await;
    // Hold the only connection to force Stop into the gap between claiming
    // completion and committing. No sleeps or scheduler assumptions.
    let connection = pool.acquire().await.unwrap();
    let finish = run.finish(&pool, Ok(generated()));
    tokio::pin!(finish);
    assert!(futures_util::poll!(&mut finish).is_pending());
    assert!(!api_cancel_summary(id.clone(), run.id.clone()));
    drop(connection);
    let outcome = finish.await.unwrap().unwrap();
    assert_eq!(outcome, Outcome::Completed(generated().data));
    let event = run.terminal_event(outcome);
    let row = summary_snapshot(&pool, id.clone()).await.unwrap();
    assert_eq!(event["processId"], run.id);
    assert_eq!(event["stage"], row.status);
    assert_eq!(Some(&event["data"]), row.data.as_ref());
    assert_eq!(row.status, "completed");
    assert_eq!(row.data, Some(generated().data));
    assert_eq!(row.meeting_name.unwrap(), "New title");
    assert!(!row.user_edited);
    let marker: (Option<String>, String) = sqlx::query_as(
        "SELECT m.action_items_source, t.meeting_name FROM meetings m
         JOIN transcript_chunks t ON t.meeting_id = m.id WHERE m.id = ?",
    )
    .bind(&id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(marker, (None, "New title".into()));
    assert!(!api_cancel_summary(id, run.id.clone()));
}

#[tokio::test]
async fn timeout_event_matches_saved_error_and_an_unlimited_retry_releases_on_delete() {
    let (pool, id) = fixture().await;
    let first = pending(&pool, &id).await;
    let outcome = first
        .finish(&pool, Err(SummaryError::Timeout(300)))
        .await
        .unwrap()
        .unwrap();
    let event = first.terminal_event(outcome);
    assert_preserved(&pool, &id, "failed").await;
    let snapshot = summary_snapshot(&pool, id.clone()).await.unwrap();
    assert_eq!(event["processId"], first.id);
    assert_eq!(event["stage"], "error");
    assert_eq!(event["message"], "LLM request timed out after 300 seconds");
    assert_eq!(event["message"], snapshot.error.unwrap());
    assert!(event["data"].is_null());
    drop(first);

    SettingsRepository::save_summary_timeout(&pool, Unlimited)
        .await
        .unwrap();
    let retry = pending_with(&pool, &id, LLMProvider::CustomOpenAI).await;
    stalled_http(&retry, async {
        SettingsRepository::save_model_config(&pool, "builtin-ai", "local", "base", None, None)
            .await
            .unwrap();
        sqlx::query(
            "CREATE TRIGGER reject_delete BEFORE DELETE ON meetings
             BEGIN SELECT RAISE(ABORT, 'synthetic delete failure'); END",
        )
        .execute(&pool)
        .await
        .unwrap();
        assert!(MeetingsRepository::delete_meeting(&pool, &id)
            .await
            .is_err());
        assert_eq!(
            summary_snapshot(&pool, id.clone()).await.unwrap().status,
            "pending"
        );
        sqlx::query("DROP TRIGGER reject_delete")
            .execute(&pool)
            .await
            .unwrap();
        cancel_deleted_meeting(&id, "previous");
        assert!(!retry.token.is_cancelled());
        let deleted = MeetingsRepository::delete_meeting(&pool, &id)
            .await
            .unwrap()
            .unwrap();
        let deleted_id = deleted.summary_process_id.unwrap();
        assert_eq!(deleted_id, retry.id);
        cancel_deleted_meeting(&id, &deleted_id);
    })
    .await;
    assert!(retry.token.is_cancelled());
    assert_eq!(retry.finish(&pool, Ok(generated())).await.unwrap(), None);
    drop(retry);
    assert!(SummaryRun::status(&pool, &id).await.unwrap().is_none());
}

#[tokio::test]
async fn deletion_leaves_local_readers_and_other_jobs_alone_and_discards_late_results() {
    for provider in ["local-llama", "claude-code"] {
        let (pool, id) = fixture().await;
        let local = pending_with(&pool, &id, LLMProvider::from_str(provider).unwrap()).await;
        let other_id = uuid::Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO meetings(id, title, created_at, updated_at)
                     VALUES (?, 'Other', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
        )
        .bind(&other_id)
        .execute(&pool)
        .await
        .unwrap();
        let other = pending_with(&pool, &other_id, LLMProvider::BuiltInAI).await;
        SettingsRepository::save_model_config(&pool, "ollama", "http", "base", None, None)
            .await
            .unwrap();
        let deleted = MeetingsRepository::delete_meeting(&pool, &id)
            .await
            .unwrap()
            .unwrap();
        let deleted_id = deleted.summary_process_id.unwrap();
        assert_eq!(deleted_id, local.id);
        cancel_deleted_meeting(&id, &deleted_id);
        assert!(!local.token.is_cancelled());
        assert!(!other.token.is_cancelled());
        let discarded = GeneratedSummary {
            data: json!({"markdown":"Deleted meeting"}),
            ..generated()
        };
        assert_eq!(local.finish(&pool, Ok(discarded)).await.unwrap(), None);
        drop(local);
        assert!(SummaryRun::status(&pool, &id).await.unwrap().is_none());
        assert_eq!(
            other.finish(&pool, Ok(generated())).await.unwrap(),
            Some(Outcome::Completed(generated().data))
        );
        assert_eq!(
            summary_snapshot(&pool, other_id).await.unwrap().data,
            Some(generated().data)
        );
    }
}

#[tokio::test]
async fn delete_during_setup_cannot_recreate_rows_even_without_foreign_keys() {
    let (pool, id) = fixture().await;
    sqlx::query("PRAGMA foreign_keys = OFF")
        .execute(&pool)
        .await
        .unwrap();
    let starting = SummaryRun::start(&pool, &id, &LLMProvider::Ollama)
        .await
        .unwrap();
    let deleted = MeetingsRepository::delete_meeting(&pool, &id)
        .await
        .unwrap()
        .unwrap();
    cancel_deleted_meeting(&id, deleted.summary_process_id.as_deref().unwrap());
    assert!(!starting.token.is_cancelled());
    assert!(matches!(
        TranscriptChunksRepository::save_transcript_data(
            &pool, &id, "Late", "ollama", "fixture", 4000, 100
        )
        .await,
        Err(sqlx::Error::RowNotFound)
    ));
    assert!(matches!(
        SummaryProcessesRepository::create_or_reset_process(&pool, &id, &starting.id).await,
        Err(sqlx::Error::RowNotFound)
    ));
    let count: i64 = sqlx::query_scalar(
        "SELECT (SELECT COUNT(*) FROM summary_processes)
        + (SELECT COUNT(*) FROM transcript_chunks) + (SELECT COUNT(*) FROM meetings)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(count, 0);
}

#[tokio::test]
async fn stop_preserves_edits_and_actions_after_stale_backfill_during_regeneration() {
    let (pool, id) = fixture().await;
    let original = "Initial\n## Action items\n- Send terms";
    let data = json!({"markdown": original});
    let prior = pending(&pool, &id).await;
    let notes = GeneratedSummary {
        data: data.clone(),
        ..generated()
    };
    assert_eq!(
        prior.finish(&pool, Ok(notes)).await.unwrap(),
        Some(Outcome::Completed(data.clone()))
    );
    drop(prior);
    let old = summary_snapshot(&pool, id.clone())
        .await
        .unwrap()
        .action_version
        .unwrap();
    assert_eq!(
        ActionItemsRepository::unsynced_meetings(&pool)
            .await
            .unwrap(),
        vec![id.clone()]
    );
    sqlx::query("INSERT INTO action_items(id, meeting_id, text, source, created_at, updated_at)
                 VALUES ('kept', ?, 'Existing AI item', 'ai', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)")
        .bind(&id).execute(&pool).await.unwrap();
    let backfill = || {
        ActionItemsRepository::sync_ai(
            &pool,
            &id,
            vec![ActionItemDraft {
                text: "Send terms".into(),
                owner_label: None,
                due_text: None,
                audio_time: None,
                transcript_id: None,
            }],
            "stale",
            &old,
            Some(ExtractedSummary {
                markdown: "Initial".into(),
                original_markdown: original.into(),
            }),
        )
    };
    let edits = json!({"markdown":"My edit\n## Action items\n- Keep this verbatim", "summary_json":[{"id":"mine"}]});
    assert!(
        SummaryProcessesRepository::update_meeting_summary(&pool, &id, &edits, true)
            .await
            .unwrap()
    );
    assert!(ActionItemsRepository::unsynced_meetings(&pool)
        .await
        .unwrap()
        .is_empty());
    assert!(!backfill().await.unwrap());
    SettingsRepository::save_summary_timeout(&pool, Unlimited)
        .await
        .unwrap();
    let run = pending_with(&pool, &id, LLMProvider::CustomOpenAI).await;
    stalled_http(&run, async {
        let pending = summary_snapshot(&pool, id.clone()).await.unwrap();
        assert_eq!(pending.status, "pending");
        assert!(pending.user_edited && pending.action_version.is_none());
        assert!(!backfill().await.unwrap());
        assert!(
            SummaryProcessesRepository::update_meeting_summary(&pool, &id, &data, false)
                .await
                .is_err()
        );
        let stored = SummaryRun::status(&pool, &id).await.unwrap().unwrap();
        assert_eq!(stored.result, stored.result_backup);
        assert_eq!(stored.result, Some(edits.to_string()));
        assert!(api_cancel_summary(id.clone(), run.id.clone()));
    })
    .await;
    assert_eq!(
        run.finish(&pool, Ok(generated())).await.unwrap(),
        Some(Outcome::Cancelled)
    );
    assert!(!backfill().await.unwrap());
    let row = SummaryRun::status(&pool, &id).await.unwrap().unwrap();
    assert_eq!(row.status, "cancelled");
    assert_eq!(row.result, Some(edits.to_string()));
    assert!(row.user_edited && row.result_backup.is_none() && row.action_items_source.is_none());
    let ids: Vec<String> = sqlx::query_scalar("SELECT id FROM action_items")
        .fetch_all(&pool)
        .await
        .unwrap();
    assert_eq!(ids, vec!["kept"]);
    assert!(
        SummaryProcessesRepository::update_meeting_summary(&pool, &id, &data, true)
            .await
            .unwrap()
    );
    assert_eq!(summary_snapshot(&pool, id).await.unwrap().data, Some(data));
}

#[tokio::test]
async fn reload_during_submission_retries_instead_of_settling_on_the_previous_result() {
    let (pool, id) = fixture().await;
    let starting = SummaryRun::start(&pool, &id, &LLMProvider::Ollama)
        .await
        .unwrap();
    assert!(summary_snapshot(&pool, id.clone()).await.is_err());
    // An early setup error releases its reservation without damaging prior data.
    drop(starting);
    let prior = summary_snapshot(&pool, id.clone()).await.unwrap();
    assert_eq!(prior.status, "completed");
    assert_eq!(prior.data.unwrap()["markdown"], "My edits");
    let retry = pending(&pool, &id).await;
    let active = summary_snapshot(&pool, id).await.unwrap();
    assert_eq!(active.process_id.as_ref(), Some(&retry.id));
    assert_eq!(active.status, "pending");
}

#[tokio::test]
async fn manual_rename_wins_and_a_rejected_title_write_rolls_back_the_whole_completion() {
    let (pool, id) = fixture().await;
    let first = pending(&pool, &id).await;
    sqlx::query(
        "CREATE TRIGGER reject_title BEFORE UPDATE OF title ON meetings
         BEGIN SELECT RAISE(ABORT, 'synthetic title failure'); END",
    )
    .execute(&pool)
    .await
    .unwrap();
    assert!(
        matches!(first.finish(&pool, Ok(generated())).await.unwrap(),
        Some(Outcome::Failed(message)) if message.contains("synthetic title failure"))
    );
    assert_preserved(&pool, &id, "failed").await;
    drop(first);

    sqlx::query("DROP TRIGGER reject_title")
        .execute(&pool)
        .await
        .unwrap();
    let retry = pending(&pool, &id).await;
    MeetingsRepository::update_meeting_title(&pool, &id, "My title")
        .await
        .unwrap();
    assert!(matches!(
        retry.finish(&pool, Ok(generated())).await.unwrap(),
        Some(Outcome::Completed(_))
    ));
    assert_eq!(
        summary_snapshot(&pool, id)
            .await
            .unwrap()
            .meeting_name
            .unwrap(),
        "My title"
    );
}

#[tokio::test]
async fn meeting_export_rejects_damaged_results_regardless_of_job_status() {
    let (pool, id) = fixture().await;
    let damaged = r#"{"markdown":"fixture""#;
    for (status, raw) in [
        ("failed", damaged.to_string()),
        ("cancelled", "  [{".to_string()),
        ("pending", damaged.to_string()),
        ("completed", serde_json::to_string(damaged).unwrap()),
    ] {
        sqlx::query("UPDATE summary_processes SET status = ?, result = ?, user_edited = 0")
            .bind(status)
            .bind(&raw)
            .execute(&pool)
            .await
            .unwrap();
        if status == "failed" {
            let ordinary = summary_snapshot(&pool, id.clone()).await.unwrap();
            assert!(ordinary.data.is_none());
        }
        let error = read_snapshot(&pool, id.clone(), true).await.unwrap_err();
        assert_eq!(error, "Unreadable saved summary.");
        let saved = SummaryProcessesRepository::get_summary_data(&pool, &id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(saved.status, status);
        assert_eq!(saved.result, Some(raw));
    }
}

#[tokio::test]
async fn meeting_export_distinguishes_truncated_double_encoding_from_quoted_text() {
    let (pool, id) = fixture().await;
    let saved = json!({"markdown": "fixture continues", "summary_json": []});
    let wrapped = json!(saved.to_string()).to_string();
    let (cut, _) = wrapped.split_once(" continues").unwrap();
    let quoted = r#""Ready" for **review**"#;
    let encoded_text = json!(quoted).to_string();
    let link = r#""[Review](#next)" is a link."#;
    let literal = r#""{\"name\"}" is a placeholder."#;
    let unreadable = Err("Unreadable saved summary.".to_string());
    for (raw, expected) in [
        (wrapped.as_str(), Ok(Some(saved))),
        (cut, unreadable.clone()),
        (r#""[{\"content\":\"fixture"#, unreadable),
        (quoted, Ok(Some(json!(quoted)))),
        (encoded_text.as_str(), Ok(Some(json!(quoted)))),
        (link, Ok(Some(json!(link)))),
        (literal, Ok(Some(json!(literal)))),
    ] {
        sqlx::query("UPDATE summary_processes SET result = ? WHERE meeting_id = ?")
            .bind(raw)
            .bind(&id)
            .execute(&pool)
            .await
            .unwrap();
        let exported = read_snapshot(&pool, id.clone(), true).await;
        assert_eq!(exported.map(|row| row.data), expected);
    }
}

#[tokio::test]
async fn meeting_export_preserves_legacy_text_and_never_recovers_pending_jobs() {
    let (pool, id) = fixture().await;
    let saved = json!({"markdown": "Saved"});
    for (raw, expected) in [
        (None, None),
        (Some(String::new()), Some(json!(""))),
        (Some("Legacy text".to_string()), Some(json!("Legacy text"))),
        (Some(r#""JSON text""#.to_string()), Some(json!("JSON text"))),
        (Some(saved.to_string()), Some(saved.clone())),
        (
            Some(json!(saved.to_string()).to_string()),
            Some(saved.clone()),
        ),
    ] {
        sqlx::query("UPDATE summary_processes SET status = 'failed', result = ?, user_edited = 0")
            .bind(raw)
            .execute(&pool)
            .await
            .unwrap();
        let exported = read_snapshot(&pool, id.clone(), true).await.unwrap();
        assert_eq!(exported.data, expected);
    }

    // A normal generation keeps the previous result and backup in sync.
    sqlx::query("UPDATE summary_processes SET status = 'processing', result_backup = result")
        .execute(&pool)
        .await
        .unwrap();
    let pending = read_snapshot(&pool, id.clone(), true).await.unwrap();
    assert_eq!(pending.status, "processing");
    assert_eq!(pending.data, Some(saved));

    // A status read would restore a missing or rewritten result from backup.
    sqlx::query(r#"UPDATE summary_processes SET result = '{"markdown":"Stripped"}'"#)
        .execute(&pool)
        .await
        .unwrap();
    let error = read_snapshot(&pool, id.clone(), true).await.unwrap_err();
    assert_eq!(error, "Saved summary is awaiting recovery.");
    sqlx::raw_sql(
        "UPDATE summary_processes SET result = NULL;
         PRAGMA query_only = ON;",
    )
    .execute(&pool)
    .await
    .unwrap();
    let error = read_snapshot(&pool, id, true).await.unwrap_err();
    assert_eq!(error, "Saved summary is awaiting recovery.");
}

#[tokio::test]
async fn status_repairs_interrupted_and_legacy_runs_but_never_expires_a_live_one() {
    let (pool, id) = fixture().await;
    let run = pending(&pool, &id).await;
    sqlx::query("UPDATE summary_processes SET start_time = '2000-01-01T00:00:00Z'")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        summary_snapshot(&pool, id.clone()).await.unwrap().status,
        "pending"
    );
    drop(run); // Native process exited, as opposed to a WebView reloading.
    assert_preserved(&pool, &id, "failed").await;
    sqlx::query(
        "UPDATE summary_processes SET status = 'processing', process_id = NULL,
         result_backup = result, result = NULL",
    )
    .execute(&pool)
    .await
    .unwrap();
    assert_preserved(&pool, &id, "failed").await;
    // An older two-command extractor could have replaced the visible result
    // while the original edited backup was still present.
    sqlx::query(
        r#"UPDATE summary_processes SET status = 'processing', result_backup = result,
           result = '{"markdown":"Stripped"}'"#,
    )
    .execute(&pool)
    .await
    .unwrap();
    assert_preserved(&pool, &id, "failed").await;
    let legacy = summary_snapshot(&pool, id).await.unwrap();
    assert!(legacy.process_id.is_none());
    assert!(legacy.error.unwrap().contains("interrupted"));
}

#[tokio::test]
async fn summary_timeout_survives_reopen_unrelated_writers_and_failed_saves() {
    let directory = tempfile::tempdir().unwrap();
    let options = SqliteConnectOptions::new()
        .filename(directory.path().join("synthetic.db"))
        .create_if_missing(true);
    let pool = SqlitePool::connect_with(options.clone()).await.unwrap();
    sqlx::migrate!("./migrations").run(&pool).await.unwrap();
    assert_eq!(
        SettingsRepository::get_summary_timeout(&pool)
            .await
            .unwrap(),
        Minutes(5)
    );
    assert_eq!(
        serde_json::to_value(Minutes(5)).unwrap(),
        json!({"minutes": 5})
    );
    assert_eq!(serde_json::to_value(Unlimited).unwrap(), json!("unlimited"));
    SettingsRepository::save_summary_timeout(&pool, Unlimited)
        .await
        .unwrap();
    assert!(SettingsRepository::get_model_config(&pool)
        .await
        .unwrap()
        .is_none());
    SettingsRepository::save_model_config(&pool, "claude", "test", "large", None, Some(2048))
        .await
        .unwrap();
    SettingsRepository::save_api_key(&pool, "claude", "synthetic-key")
        .await
        .unwrap();
    SettingsRepository::save_claude_cli_path(&pool, Some("test-cli"))
        .await
        .unwrap();
    SettingsRepository::save_custom_openai_config(
        &pool,
        &crate::summary::CustomOpenAIConfig {
            endpoint: "http://127.0.0.1".into(),
            model: "fake".into(),
            api_key: None,
            max_tokens: None,
            temperature: None,
            top_p: None,
        },
    )
    .await
    .unwrap();
    pool.close().await;
    let pool = SqlitePool::connect_with(options).await.unwrap();
    assert_eq!(
        SettingsRepository::get_summary_timeout(&pool)
            .await
            .unwrap(),
        Unlimited
    );
    let id = uuid::Uuid::new_v4().to_string();
    let run = SummaryRun::start(&pool, &id, &LLMProvider::CustomOpenAI)
        .await
        .unwrap();
    SettingsRepository::save_summary_timeout(&pool, Minutes(90))
        .await
        .unwrap();
    assert_eq!(run.policy().timeout, None);
    drop(run);
    let next = SummaryRun::start(&pool, &id, &LLMProvider::Claude)
        .await
        .unwrap();
    assert_eq!(next.policy().timeout, Some(Duration::from_secs(5400)));
    for invalid in [0, 1441, u32::MAX] {
        assert!(
            SettingsRepository::save_summary_timeout(&pool, Minutes(invalid))
                .await
                .is_err()
        );
    }
    for malformed in ["null", r#"{"minutes":-1}"#, r#"{"minutes":1.5}"#, r#""0""#] {
        assert!(serde_json::from_str::<SummaryTimeout>(malformed).is_err());
    }
    sqlx::query(
        "CREATE TRIGGER reject_timeout BEFORE UPDATE ON summary_preferences
                 BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END",
    )
    .execute(&pool)
    .await
    .unwrap();
    assert!(SettingsRepository::save_summary_timeout(&pool, Unlimited)
        .await
        .is_err());
    assert_eq!(
        SettingsRepository::get_summary_timeout(&pool)
            .await
            .unwrap(),
        Minutes(90)
    );
    let config = SettingsRepository::get_model_config(&pool)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(config.summary_max_tokens, Some(2048));
    assert_eq!(config.anthropic_api_key.as_deref(), Some("synthetic-key"));
    assert_eq!(config.claude_cli_path.as_deref(), Some("test-cli"));
    assert_eq!(config.get_custom_openai_config().unwrap().model, "fake");
    drop(next);
    // The preference is required for HTTP generation only. Its failure
    // cannot turn into an accidental unlimited wait or block local providers.
    sqlx::query("DROP TABLE summary_preferences")
        .execute(&pool)
        .await
        .unwrap();
    assert!(SummaryRun::start(&pool, &id, &LLMProvider::OpenRouter)
        .await
        .is_err());
    for provider in [LLMProvider::BuiltInAI, LLMProvider::ClaudeCli] {
        let local = SummaryRun::start(&pool, &id, &provider).await.unwrap();
        assert!(local.policy().cancellation.is_some());
    }
    pool.close().await;
}
