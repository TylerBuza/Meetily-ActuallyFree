use crate::database::models::SummaryProcess;
use crate::database::repositories::meeting::MeetingsRepository;
use chrono::Utc;
use serde_json::Value;
use sqlx::SqlitePool;
use tracing::{error, info as log_info};

pub struct SummaryProcessesRepository;

impl SummaryProcessesRepository {
    /// Retrieves the current summary process state for a given meeting ID.
    pub async fn get_summary_data(
        pool: &SqlitePool,
        meeting_id: &str,
    ) -> Result<Option<SummaryProcess>, sqlx::Error> {
        // A long-running request can be polled many times. Read one snapshot
        // including title and edit provenance, never the meeting's transcripts.
        sqlx::query_as::<_, SummaryProcess>(
            "SELECT p.*, m.title AS meeting_name FROM summary_processes p
             JOIN meetings m ON m.id = p.meeting_id WHERE p.meeting_id = ?",
        )
        .bind(meeting_id)
        .fetch_optional(pool)
        .await
    }

    /// Saves summary content. `user_edit` marks the text as the user's so
    /// regeneration asks before replacing it; app-side rewrites pass false.
    pub async fn update_meeting_summary(
        pool: &SqlitePool,
        meeting_id: &str,
        summary: &Value,
        user_edit: bool,
    ) -> Result<bool, sqlx::Error> {
        let mut transaction = pool.begin().await?;

        let meeting_exists: bool = sqlx::query("SELECT 1 FROM meetings WHERE id = ?")
            .bind(meeting_id)
            .fetch_optional(&mut *transaction)
            .await?
            .is_some();

        if !meeting_exists {
            log_info!(
                "Attempted to save summary for a non-existent meeting_id: {}",
                meeting_id
            );
            transaction.rollback().await?;
            return Ok(false);
        }

        let result_json = serde_json::to_string(summary);
        if result_json.is_err() {
            error!("Can't convert the json to string for saving to Database");
            transaction.rollback().await?;
            return Ok(false);
        }
        let now = Utc::now();

        sqlx::query(
            "UPDATE summary_processes SET result = ?, updated_at = ?, \
             user_edited = CASE WHEN ? THEN 1 ELSE user_edited END WHERE meeting_id = ?",
        )
        .bind(&result_json.unwrap())
        .bind(now)
        .bind(user_edit)
        .bind(meeting_id)
        .execute(&mut *transaction)
        .await?;

        sqlx::query("UPDATE meetings SET updated_at = ? WHERE id = ?")
            .bind(now)
            .bind(meeting_id)
            .execute(&mut *transaction)
            .await?;

        transaction.commit().await?;

        log_info!(
            "Successfully updated summary and timestamp for meeting_id: {}",
            meeting_id
        );
        Ok(true)
    }

    pub async fn create_or_reset_process(
        pool: &SqlitePool,
        meeting_id: &str,
        process_id: &str,
    ) -> Result<(), sqlx::Error> {
        log_info!(
            "Creating or resetting summary process for meeting_id: {}",
            meeting_id
        );
        let now = Utc::now();
        sqlx::query(
            r#"
            INSERT INTO summary_processes (meeting_id, process_id, status, created_at, updated_at, start_time)
            VALUES (?, ?, 'PENDING', ?, ?, ?)
            ON CONFLICT(meeting_id) DO UPDATE SET
                process_id = excluded.process_id,
                status = 'PENDING',
                updated_at = excluded.updated_at,
                start_time = excluded.start_time,
                end_time = NULL,
                result_backup = COALESCE(result, result_backup),
                result_backup_timestamp = excluded.updated_at,
                result = COALESCE(result, result_backup),
                error = NULL
            "#
        )
        .bind(meeting_id)
        .bind(process_id)
        .bind(now)
        .bind(now)
        .bind(now)
        .execute(pool)
        .await?;
        log_info!(
            "Backed up existing summary before regeneration for meeting_id: {}",
            meeting_id
        );
        Ok(())
    }

    pub async fn update_process_completed(
        pool: &SqlitePool,
        meeting_id: &str,
        process_id: &str,
        result: &Value,
        generated_title: Option<&str>,
        chunk_count: i64,
        processing_time: f64,
    ) -> Result<bool, sqlx::Error> {
        let now = Utc::now();
        let result_str = serde_json::to_string(result)
            .map_err(|e| sqlx::Error::Protocol(format!("Failed to serialize result: {}", e)))?;

        let mut transaction = pool.begin().await?;
        let result = sqlx::query(
            r#"
            UPDATE summary_processes
            SET status = 'completed', result = ?, updated_at = ?, end_time = ?, chunk_count = ?, processing_time = ?, error = NULL, result_backup = NULL, result_backup_timestamp = NULL, user_edited = 0
            WHERE meeting_id = ? AND process_id = ? AND status = 'PENDING'
            "#
        )
        .bind(result_str)
        .bind(now)
        .bind(now)
        .bind(chunk_count)
        .bind(processing_time)
        .bind(meeting_id)
        .bind(process_id)
        .execute(&mut *transaction)
        .await?;
        if result.rows_affected() == 0 {
            transaction.rollback().await?;
            return Ok(false);
        }
        // A new summary can carry new action items. Clearing the marker lets the
        // app read them into the meeting's action item list, even if the
        // meeting page is not open when the summary finishes.
        sqlx::query("UPDATE meetings SET action_items_source = NULL WHERE id = ?")
            .bind(meeting_id)
            .execute(&mut *transaction)
            .await?;
        if let Some(title) = generated_title {
            MeetingsRepository::update_generated_meeting_title(&mut transaction, meeting_id, title)
                .await?;
        }
        transaction.commit().await?;
        log_info!(
            "Summary completed and backup cleared for meeting_id: {}",
            meeting_id
        );
        Ok(true)
    }

    /// Only a matching pending run may restore a result. A NULL id is used
    /// solely to recover a pre-migration row after an interrupted run.
    pub async fn finish_unsuccessful(
        pool: &SqlitePool,
        meeting_id: &str,
        process_id: Option<&str>,
        error: Option<&str>,
    ) -> Result<bool, sqlx::Error> {
        let now = Utc::now();
        let result = sqlx::query(
            r#"
            UPDATE summary_processes
            SET
                status = ?,
                error = ?,
                updated_at = ?,
                end_time = ?,
                result = COALESCE(result, result_backup),
                result_backup = NULL,
                result_backup_timestamp = NULL
            WHERE meeting_id = ? AND process_id IS ?
                AND lower(status) IN ('pending', 'processing', 'summarizing')
            "#,
        )
        .bind(if error.is_some() {
            "failed"
        } else {
            "cancelled"
        })
        .bind(error)
        .bind(now)
        .bind(now)
        .bind(meeting_id)
        .bind(process_id)
        .execute(pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }
}
