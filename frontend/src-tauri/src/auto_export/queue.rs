use super::{
    files::{Destination, Directory, Prepared, Receipt},
    AutoExport, Error, Format, Result,
};
use chrono::{DateTime, Utc};
use serde::Serialize;
use serde_json::Value;
use sqlx::{SqliteConnection, SqlitePool};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tokio::sync::Notify;
use uuid::Uuid;

// SQLx invokes these callbacks on the connection's own thread. Only set a
// flag and wake the listener. No queries, disk work or WebView calls here.
pub(crate) async fn install_hooks(
    connection: &mut SqliteConnection,
    changed: Arc<Notify>,
) -> sqlx::Result<()> {
    let mut handle = connection.lock_handle().await?;
    let dirty = Arc::new(AtomicBool::new(false));
    let update = dirty.clone();
    handle.set_update_hook(move |change| {
        if matches!(change.table, "auto_export_jobs" | "auto_export_settings") {
            update.store(true, Ordering::Relaxed);
        }
    });
    let rollback = dirty.clone();
    handle.set_rollback_hook(move || rollback.store(false, Ordering::Relaxed));
    handle.set_commit_hook(move || {
        if dirty.swap(false, Ordering::Relaxed) {
            changed.notify_one();
        }
        true
    });
    Ok(())
}

#[derive(sqlx::FromRow)]
pub(super) struct Config {
    pub version: i64,
    pub grant_id: Option<String>,
    pub format: Format,
    pub pattern: String,
}

pub(super) async fn config(pool: &SqlitePool) -> Result<Config> {
    Ok(
        sqlx::query_as("SELECT * FROM auto_export_settings WHERE id = 1")
            .fetch_one(pool)
            .await?,
    )
}

/// Copying a library is not consent to publish its documents. In particular,
/// an imported database cannot bring file ownership into this installation.
pub(crate) async fn reset_imported_library(pool: &SqlitePool) -> sqlx::Result<()> {
    let mut tx = pool.begin().await?;
    sqlx::query("UPDATE auto_export_settings SET grant_id = NULL, version = version + 1")
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM auto_export_jobs")
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM auto_export_files")
        .execute(&mut *tx)
        .await?;
    tx.commit().await
}

pub(super) async fn configure(
    pool: &SqlitePool,
    config: &Config,
    folder_changed: bool,
) -> Result<()> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let changed = sqlx::query(
        "UPDATE auto_export_settings SET version = version + 1, grant_id = ?, format = ?, pattern = ?
         WHERE id = 1 AND version = ?"
    ).bind(&config.grant_id).bind(config.format).bind(&config.pattern).bind(config.version)
        .execute(&mut *tx).await?;
    if changed.rows_affected() != 1 {
        return Err(Error::Settings);
    }
    if config.grant_id.is_none() {
        sqlx::query("DELETE FROM auto_export_jobs")
            .execute(&mut *tx)
            .await?;
    } else {
        if folder_changed {
            // Do not copy the previous folder's saved meetings to a new one.
            sqlx::query("DELETE FROM auto_export_jobs WHERE state = 'saved'")
                .execute(&mut *tx)
                .await?;
        }
        // Render in the new format. In-flight bytes for the old choice are
        // never redirected. Only outstanding saves follow the user's change.
        retry(&mut tx).await?;
    }
    tx.commit().await?;
    Ok(())
}

pub(super) async fn retry(connection: &mut SqliteConnection) -> Result<()> {
    // Also signal queued work if the renderer missed the original notification.
    sqlx::query(
        "UPDATE auto_export_jobs SET state = 'queued', ticket = NULL, failure = NULL
         WHERE state IN ('failed', 'rendering', 'queued')",
    )
    .execute(connection)
    .await?;
    Ok(())
}

#[derive(Serialize, sqlx::FromRow)]
struct Meeting {
    id: String,
    title: String,
    created_at: DateTime<Utc>,
    duration_seconds: Option<f64>,
}

#[derive(Serialize, sqlx::FromRow)]
struct Turn {
    id: String,
    text: String,
    audio_start_time: Option<f64>,
    speaker: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct Snapshot {
    ticket: String,
    format: Format,
    meeting: Meeting,
    transcripts: Vec<Turn>,
    summary: Option<Value>,
}

#[derive(Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub(crate) enum Reply {
    Idle,
    Ready { job: Snapshot },
    Superseded,
    Failed { reason: Error },
    Saved,
}

async fn snapshot(pool: &SqlitePool, id: &str, ticket: String) -> Result<Option<Snapshot>> {
    let mut tx = pool.begin().await?;
    let format = sqlx::query_scalar(
        "SELECT s.format FROM auto_export_settings s, auto_export_jobs j
         WHERE s.grant_id IS NOT NULL AND j.meeting_id = ? AND j.ticket = ?",
    )
    .bind(id)
    .bind(&ticket)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(format) = format else {
        return Ok(None);
    };

    // Bound the one snapshot in flight before allocating the rows. Count,
    // ordered turns, title and saved summary all see the same SQLite version.
    let (count, bytes, duration): (i64, i64, Option<f64>) = sqlx::query_as(
        "SELECT COUNT(*), COALESCE(SUM(length(CAST(transcript AS BLOB)) +
             length(CAST(id AS BLOB)) + COALESCE(length(CAST(speaker AS BLOB)), 0)), 0)
             + (SELECT length(CAST(title AS BLOB)) FROM meetings WHERE id = ?1)
             + COALESCE((SELECT COALESCE(length(CAST(result AS BLOB)), 0) +
                        COALESCE(length(CAST(result_backup AS BLOB)), 0)
                        FROM summary_processes WHERE meeting_id = ?1), 0),
             MAX(COALESCE(audio_end_time, audio_start_time + COALESCE(duration, 0)))
         FROM transcripts WHERE meeting_id = ?1",
    )
    .bind(id)
    .fetch_one(&mut *tx)
    .await?;
    if count > 25_000 || bytes > 8 * 1024 * 1024 {
        return Err(Error::TooLarge);
    }
    if duration.is_some_and(|seconds| !seconds.is_finite()) {
        return Err(Error::Read);
    }
    let meeting = sqlx::query_as(
        "SELECT id, title, created_at, ? AS duration_seconds FROM meetings WHERE id = ?",
    )
    .bind(duration)
    .bind(id)
    .fetch_one(&mut *tx)
    .await?;
    let transcripts = sqlx::query_as::<_, Turn>(
        "SELECT id, transcript AS text, audio_start_time, speaker FROM transcripts
         WHERE meeting_id = ? ORDER BY audio_start_time, rowid",
    )
    .bind(id)
    .fetch_all(&mut *tx)
    .await?;
    if transcripts.len() as i64 != count
        || transcripts
            .iter()
            .any(|t| t.id.is_empty() || t.audio_start_time.is_some_and(|s| !s.is_finite()))
    {
        return Err(Error::Read);
    }
    let row = sqlx::query_as::<_, (String, bool, Option<String>, Option<String>)>(
        "SELECT lower(status), user_edited, result, result_backup FROM summary_processes WHERE meeting_id = ?"
    ).bind(id).fetch_optional(&mut *tx).await?;
    tx.commit().await?;
    let mut summary = None;
    if let Some((status, edited, result, backup)) = row {
        let pending_status = status.clone();
        summary = tokio::task::spawn_blocking(move || {
            crate::summary::commands::saved_export_summary(&pending_status, result, backup)
        })
        .await
        .map_err(|_| Error::Read)?
        .map_err(|_| Error::Read)?;
        if matches!(summary, None | Some(Value::Null))
            && (edited
                || !matches!(
                    status.as_str(),
                    "idle"
                        | "pending"
                        | "processing"
                        | "summarizing"
                        | "cancelled"
                        | "failed"
                        | "error"
                ))
        {
            return Err(Error::Read);
        }
        if let Some(Value::Object(fields)) = &mut summary {
            // Never send backup text or a cached translation to the renderer.
            let was_empty = fields.is_empty();
            fields.remove("original_markdown");
            fields.remove("english_cache");
            if !was_empty && fields.is_empty() {
                return Err(Error::Read);
            }
        }
    }
    Ok(Some(Snapshot {
        ticket,
        format,
        meeting,
        transcripts,
        summary,
    }))
}

pub(super) async fn next(pool: &SqlitePool, recover: bool) -> Result<Reply> {
    // Startup and focus also call this. Avoid acquiring SQLite's writer lock
    // for those checks when automatic export is off.
    if !sqlx::query_scalar::<_, bool>(
        "SELECT grant_id IS NOT NULL FROM auto_export_settings WHERE id = 1",
    )
    .fetch_one(pool)
    .await?
    {
        return Ok(Reply::Idle);
    }
    if recover {
        // One main window. A new renderer may have replaced the one that
        // owned the last ticket. Failed documents wait for explicit Retry.
        sqlx::query(
            "UPDATE auto_export_jobs SET state = 'queued', ticket = NULL WHERE state = 'rendering'",
        )
        .execute(pool)
        .await?;
    }
    let ticket = Uuid::new_v4().to_string();
    // The write waits for the transaction whose commit hook woke us. This
    // also prevents two callers from rendering different meetings at once.
    let id = sqlx::query_scalar::<_, String>(
        "UPDATE auto_export_jobs SET state = 'rendering', ticket = ?
         WHERE meeting_id = (SELECT meeting_id FROM auto_export_jobs WHERE state = 'queued' ORDER BY rowid LIMIT 1)
           AND NOT EXISTS (SELECT 1 FROM auto_export_jobs WHERE state = 'rendering')
           AND (SELECT grant_id FROM auto_export_settings WHERE id = 1) IS NOT NULL
         RETURNING meeting_id"
    ).bind(&ticket).fetch_optional(pool).await?;
    let Some(id) = id else { return Ok(Reply::Idle) };
    match snapshot(pool, &id, ticket.clone()).await {
        Ok(Some(job)) => Ok(Reply::Ready { job }),
        Ok(None) => Ok(Reply::Superseded),
        Err(reason) => fail(pool, &ticket, reason).await,
    }
}

async fn fail(pool: &SqlitePool, ticket: &str, reason: Error) -> Result<Reply> {
    let result = sqlx::query(
        "UPDATE auto_export_jobs SET state = 'failed', failure = ?, ticket = NULL WHERE ticket = ?",
    )
    .bind(reason)
    .bind(ticket)
    .execute(pool)
    .await?;
    Ok(if result.rows_affected() == 1 {
        Reply::Failed { reason }
    } else {
        Reply::Superseded
    })
}

#[derive(sqlx::FromRow)]
struct Plan {
    meeting_id: String,
    title: String,
    created_at: DateTime<Utc>,
    grant_id: String,
    format: Format,
    pattern: String,
}

impl AutoExport {
    pub(super) async fn finish(
        &self,
        pool: &SqlitePool,
        ticket: &str,
        rendered: Result<Vec<u8>>,
    ) -> Result<Reply> {
        let _writer = self.writer.lock().await;
        let result = match rendered {
            Ok(bytes) => self.write(pool, ticket, bytes).await,
            Err(error) => Err(error),
        };
        match result {
            Ok(reply) => Ok(reply),
            Err(reason) => fail(pool, ticket, reason).await,
        }
    }

    async fn write(&self, pool: &SqlitePool, ticket: &str, bytes: Vec<u8>) -> Result<Reply> {
        let plan = sqlx::query_as::<_, Plan>(
            "SELECT j.meeting_id, m.title, m.created_at, s.grant_id, s.format, s.pattern
             FROM auto_export_jobs j JOIN meetings m ON m.id = j.meeting_id, auto_export_settings s
             WHERE j.state = 'rendering' AND j.ticket = ? AND s.grant_id IS NOT NULL",
        )
        .bind(ticket)
        .fetch_optional(pool)
        .await?;
        let Some(plan) = plan else {
            return Ok(Reply::Superseded);
        };
        let data = self.data.clone();
        let directory = tokio::task::spawn_blocking(move || Directory::load(&data, &plan.grant_id))
            .await
            .map_err(|_| Error::Folder)??;
        let key = directory.key();
        let receipt = sqlx::query_as::<_, Receipt>(
            "SELECT filename, digest FROM auto_export_files WHERE meeting_id = ? AND directory_key = ? AND format = ?"
        ).bind(&plan.meeting_id).bind(&key).bind(plan.format).fetch_optional(pool).await?;
        let destination = Destination {
            directory,
            meeting_id: plan.meeting_id,
            title: plan.title,
            created_at: plan.created_at,
            format: plan.format,
            pattern: plan.pattern,
            receipt,
        };
        // Hashing, writing, syncing and checking the previous file all happen
        // off Tokio with no SQLite connection or lock held.
        let pool = pool.clone();
        let ticket = ticket.to_owned();
        tokio::task::spawn_blocking(move || {
            let prepared = destination.prepare(bytes)?;
            // Own the final transaction and rename on the same worker. Never
            // wait for a blocking thread while holding SQLite's writer lock,
            // or detach a rename from the transaction when a caller goes away.
            tokio::runtime::Handle::current().block_on(commit_document(&pool, &ticket, prepared))
        })
        .await
        .map_err(|_| Error::Write)?
    }
}

/// Run on the blocking worker. A committed edit, delete or settings change
/// revokes the ticket. Drop then removes the unpublished staging file.
pub(super) async fn commit_document(
    pool: &SqlitePool,
    ticket: &str,
    prepared: Prepared,
) -> Result<Reply> {
    let key = prepared.directory.key();
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let updated = sqlx::query(
        "UPDATE auto_export_jobs SET state = 'saved', ticket = NULL
         WHERE ticket = ? AND meeting_id = ? AND state = 'rendering'",
    )
    .bind(ticket)
    .bind(&prepared.meeting_id)
    .execute(&mut *tx)
    .await?;
    if updated.rows_affected() == 0 {
        return Ok(Reply::Superseded);
    }
    sqlx::query(
        "INSERT INTO auto_export_files (meeting_id, directory_key, format, filename, digest)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT(meeting_id, directory_key, format)
         DO UPDATE SET filename = excluded.filename, digest = excluded.digest",
    )
    .bind(&prepared.meeting_id)
    .bind(key)
    .bind(prepared.format)
    .bind(&prepared.receipt.filename)
    .bind(&prepared.receipt.digest)
    .execute(&mut *tx)
    .await?;
    prepared.publish()?;
    tx.commit().await?;
    Ok(Reply::Saved)
}
