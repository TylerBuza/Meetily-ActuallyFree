use super::{
    files::{Destination, Directory, Publication, Receipt},
    AutoExport, Error, Format, Result,
};
use chrono::{DateTime, Utc};
use serde::Serialize;
use serde_json::Value;
use sqlx::{Connection, SqliteConnection, SqlitePool};
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tokio::{runtime::Handle, sync::Notify};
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
pub(crate) async fn reset_imported_library(connection: &mut SqliteConnection) -> sqlx::Result<()> {
    let mut tx = connection.begin().await?;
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
    version: i64,
    format: Format,
    pattern: String,
}

impl AutoExport {
    pub(super) async fn claim(&self, pool: &SqlitePool, recover: bool) -> Result<Reply> {
        // Startup and focus do not need either writer when export is off.
        // The atomic claim below checks the grant again after any wait.
        if !sqlx::query_scalar::<_, bool>(
            "SELECT grant_id IS NOT NULL FROM auto_export_settings WHERE id = 1",
        )
        .fetch_one(pool)
        .await?
        {
            return Ok(Reply::Idle);
        }
        // Reloading the renderer while a device is stalled must not stack up
        // rendered byte buffers. Wait before claiming, without a pool checkout.
        let _writer = self.writer.lock().await;
        next(pool, recover).await
    }

    pub(super) async fn finish(
        &self,
        pool: &SqlitePool,
        ticket: &str,
        rendered: Result<Vec<u8>>,
    ) -> Result<Reply> {
        let writer = self.writer.clone().lock_owned().await;
        let bytes = match rendered {
            Ok(bytes) => bytes,
            Err(error) => return fail(pool, ticket, error).await,
        };
        let pool = pool.clone();
        let ticket = ticket.to_owned();
        let data = self.data.clone();
        #[cfg(test)]
        let pause = self.pause.lock().unwrap().take();
        tokio::task::spawn_blocking(move || {
            // Moving this guard into the worker keeps publication serialized
            // through acknowledgement even if a reload drops the JoinHandle.
            let _writer = writer;
            match write(
                &pool,
                &data,
                &ticket,
                bytes,
                #[cfg(test)]
                pause,
            ) {
                Ok(reply) => Ok(reply),
                Err(reason) => Handle::current().block_on(fail(&pool, &ticket, reason)),
            }
        })
        .await
        .map_err(|_| Error::Write)?
    }
}

/// Blocking worker only. Each database operation finishes and releases its
/// connection before any filesystem operation, including temporary-file Drop.
fn write(
    pool: &SqlitePool,
    data: &Path,
    ticket: &str,
    bytes: Vec<u8>,
    #[cfg(test)] pause: Option<super::tests::Pause>,
) -> Result<Reply> {
    let rt = Handle::current();
    let plan = rt.block_on(
        sqlx::query_as::<_, Plan>(
            "SELECT j.meeting_id, m.title, m.created_at, s.grant_id, s.version, s.format, s.pattern
         FROM auto_export_jobs j JOIN meetings m ON m.id = j.meeting_id, auto_export_settings s
         WHERE j.state = 'rendering' AND j.ticket = ? AND s.grant_id IS NOT NULL",
        )
        .bind(ticket)
        .fetch_optional(pool),
    )?;
    let Some(plan) = plan else {
        return Ok(Reply::Superseded);
    };
    let directory = Directory::load(data, &plan.grant_id)?;
    let receipt = rt.block_on(
        sqlx::query_as::<_, Receipt>(
            "SELECT filename, digest, pending_digest FROM auto_export_files
         WHERE meeting_id = ? AND directory_key = ? AND format = ?",
        )
        .bind(&plan.meeting_id)
        .bind(directory.key())
        .bind(plan.format)
        .fetch_optional(pool),
    )?;
    let prepared = Destination {
        directory,
        meeting_id: plan.meeting_id,
        title: plan.title,
        created_at: plan.created_at,
        format: plan.format,
        pattern: plan.pattern,
        receipt,
        #[cfg(test)]
        pause,
    }
    .prepare(bytes)?;

    let document = prepared.receipt.clone();
    let claim = Claim {
        ticket,
        grant: &plan.grant_id,
        version: plan.version,
        document: &document,
    };
    if !rt.block_on(claim.reserve(pool))? {
        return Ok(Reply::Superseded);
    }

    let mut issued = false;
    let result = prepared.publish(|| {
        // A removed or replaced local grant must no longer authorize this
        // folder, even if the settings row is unchanged.
        if Directory::load(data, claim.grant)?.key() != document.directory_key {
            return Err(Error::Folder);
        }
        issued = rt.block_on(claim.current(pool))?;
        Ok(issued)
    });
    if !issued {
        // Rejected before the OS call: there is no ambiguous outcome to recover.
        rt.block_on(claim.withdraw(pool))?;
    }
    if !result? {
        return Ok(Reply::Superseded);
    }
    rt.block_on(claim.confirm(pool))
}

/// Database-only operations. The confirmed fingerprint and the one candidate
/// cover both sides of a crash or a lost completion after issuing the rename.
struct Claim<'a> {
    ticket: &'a str,
    grant: &'a str,
    version: i64,
    document: &'a Publication,
}

impl Claim<'_> {
    async fn reserve(&self, pool: &SqlitePool) -> Result<bool> {
        let d = self.document;
        let reserved = sqlx::query(
            "INSERT INTO auto_export_files
                (meeting_id, directory_key, format, filename, digest, pending_digest)
             SELECT j.meeting_id, ?, s.format, ?, ?, ?
             FROM auto_export_jobs j, auto_export_settings s
             WHERE j.meeting_id = ? AND j.ticket = ? AND j.state = 'rendering'
               AND s.grant_id = ? AND s.version = ? AND s.format = ?
             ON CONFLICT(meeting_id, directory_key, format) DO UPDATE
                SET digest = excluded.digest, pending_digest = excluded.pending_digest",
        )
        .bind(&d.directory_key)
        .bind(&d.filename)
        .bind(&d.confirmed)
        .bind(&d.digest)
        .bind(&d.meeting_id)
        .bind(self.ticket)
        .bind(self.grant)
        .bind(self.version)
        .bind(d.format)
        .execute(pool)
        .await?;
        Ok(reserved.rows_affected() == 1)
    }

    // The last cancellable point follows all path and metadata probes. An edit,
    // retry, deletion, folder change or disable while they stalled wins here.
    async fn current(&self, pool: &SqlitePool) -> Result<bool> {
        let d = self.document;
        Ok(sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1 FROM auto_export_jobs j JOIN auto_export_files f USING(meeting_id)
                JOIN auto_export_settings s ON s.format = f.format
                WHERE j.meeting_id = ? AND j.ticket = ? AND j.state = 'rendering'
                  AND s.grant_id = ? AND s.version = ? AND f.directory_key = ?
                  AND f.filename = ? AND f.pending_digest = ?
            )",
        )
        .bind(&d.meeting_id)
        .bind(self.ticket)
        .bind(self.grant)
        .bind(self.version)
        .bind(&d.directory_key)
        .bind(&d.filename)
        .bind(&d.digest)
        .fetch_one(pool)
        .await?)
    }

    async fn withdraw(&self, pool: &SqlitePool) -> Result<()> {
        let d = self.document;
        let cleanup = if d.confirmed.is_empty() {
            "DELETE FROM auto_export_files WHERE meeting_id = ? AND directory_key = ?
             AND format = ? AND pending_digest = ? AND digest = ''"
        } else {
            "UPDATE auto_export_files SET pending_digest = NULL WHERE meeting_id = ?
             AND directory_key = ? AND format = ? AND pending_digest = ?"
        };
        sqlx::query(cleanup)
            .bind(&d.meeting_id)
            .bind(&d.directory_key)
            .bind(d.format)
            .bind(&d.digest)
            .execute(pool)
            .await?;
        Ok(())
    }

    async fn confirm(&self, pool: &SqlitePool) -> Result<Reply> {
        let d = self.document;
        let mut tx = pool.begin().await?;
        // A late success still describes the actual file. Remember its identity
        // for a fresh edit, without recreating a deleted meeting's receipt or
        // touching settings. Only the original ticket can finish its job.
        let recorded = sqlx::query(
            "UPDATE auto_export_files SET digest = pending_digest, pending_digest = NULL
             WHERE meeting_id = ? AND directory_key = ? AND format = ? AND pending_digest = ?",
        )
        .bind(&d.meeting_id)
        .bind(&d.directory_key)
        .bind(d.format)
        .bind(&d.digest)
        .execute(&mut *tx)
        .await?;
        if recorded.rows_affected() == 0 {
            return Ok(Reply::Superseded);
        }
        let updated = sqlx::query(
            "UPDATE auto_export_jobs SET state = 'saved', ticket = NULL
             WHERE ticket = ? AND meeting_id = ? AND state = 'rendering'",
        )
        .bind(self.ticket)
        .bind(&d.meeting_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(if updated.rows_affected() == 1 {
            Reply::Saved
        } else {
            Reply::Superseded
        })
    }
}
