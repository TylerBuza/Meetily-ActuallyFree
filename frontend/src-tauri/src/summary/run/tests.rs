use super::*;
use crate::database::repositories::{
    meeting::MeetingsRepository,
    setting::SummaryTimeout::{self, Minutes, Unlimited},
    transcript_chunk::TranscriptChunksRepository,
};
use crate::summary::commands::{api_cancel_summary, summary_snapshot};
use serde_json::json;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};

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
    SummaryProcessesRepository::update_meeting_summary(
        &pool,
        &id,
        &json!({"markdown":"My edits"}),
        true,
    )
    .await
    .unwrap();
    sqlx::query("UPDATE summary_processes SET status = 'completed'")
        .execute(&pool)
        .await
        .unwrap();
    (pool, id)
}

async fn pending(pool: &SqlitePool, id: &str) -> SummaryRun {
    let run = SummaryRun::start(pool, id, &LLMProvider::Ollama)
        .await
        .unwrap();
    SummaryProcessesRepository::create_or_reset_process(pool, id, &run.id)
        .await
        .unwrap();
    run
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
    let retry = pending(&pool, &id).await;
    assert!(retry.policy().timeout.is_none());
    assert!(MeetingsRepository::delete_meeting(&pool, &id)
        .await
        .unwrap());
    cancel_deleted_meeting(&id);
    assert!(retry.token.is_cancelled());
    assert_eq!(retry.finish(&pool, Ok(generated())).await.unwrap(), None);
    drop(retry);
    assert!(SummaryRun::status(&pool, &id).await.unwrap().is_none());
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
