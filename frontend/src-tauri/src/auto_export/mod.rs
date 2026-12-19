//! Opt-in automatic meeting exports. SQLite owns enrollment, work and receipts.
//! The main WebView supplies only the rendered document for a one-use ticket.
pub(crate) mod commands;
mod files;
mod queue;

use files::Directory;
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::Mutex;
use uuid::Uuid;

pub(crate) use queue::{install_hooks, reset_imported_library};

type Result<T> = std::result::Result<T, Error>;

// Only these categories cross IPC or enter a failure record. Do not forward
// filesystem, SQL or formatting errors: they can contain paths or content.
#[derive(Debug, Clone, Copy, Eq, PartialEq, Serialize, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(type_name = "TEXT", rename_all = "snake_case")]
pub(crate) enum Error {
    Settings,
    Selection,
    Pattern,
    Folder,
    Conflict,
    Read,
    TooLarge,
    Render,
    Unsupported,
    Write,
    Database,
}

impl From<sqlx::Error> for Error {
    fn from(_: sqlx::Error) -> Self {
        Self::Database
    }
}

#[derive(Debug, Clone, Copy, Eq, PartialEq, Deserialize, Serialize, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(type_name = "TEXT", rename_all = "lowercase")]
pub(crate) enum Format {
    Markdown,
    Pdf,
    Docx,
    Json,
    Txt,
}

impl Format {
    fn extension(self) -> &'static str {
        match self {
            Self::Markdown => "md",
            Self::Pdf => "pdf",
            Self::Docx => "docx",
            Self::Json => "json",
            Self::Txt => "txt",
        }
    }

    fn accepts(self, bytes: &[u8]) -> bool {
        match self {
            Self::Markdown => bytes.starts_with(b"# ") && std::str::from_utf8(bytes).is_ok(),
            Self::Txt => !bytes.is_empty() && std::str::from_utf8(bytes).is_ok(),
            Self::Json => serde_json::from_slice::<serde_json::Value>(bytes)
                .is_ok_and(|v| v["markdown"].as_str().is_some_and(|s| s.starts_with("# "))),
            Self::Pdf => bytes.starts_with(b"%PDF-") && bytes.ends_with(b"%%EOF"),
            // Packer creates a ZIP with no archive comment. Require its end
            // record as well as the Word entry before accepting a replacement.
            Self::Docx => {
                bytes.len() >= 22
                    && bytes.starts_with(b"PK\x03\x04")
                    && bytes[bytes.len() - 22..].starts_with(b"PK\x05\x06")
                    && bytes.windows(17).any(|s| s == b"word/document.xml")
            }
        }
    }
}

pub(crate) struct AutoExport {
    data: PathBuf,
    selection: Mutex<Option<(Uuid, Directory)>>,
    // Only claims and publication serialize. The blocking worker owns this
    // gate even if the invoking WebView goes away during the OS write.
    writer: Arc<Mutex<()>>,
    #[cfg(test)]
    pause: std::sync::Mutex<Option<tests::Pause>>,
}

#[derive(Serialize)]
pub(crate) struct Choice {
    id: Uuid,
    folder: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Change {
    version: i64,
    enabled: bool,
    selection: Option<Uuid>,
    format: Option<Format>,
    pattern: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Settings {
    version: i64,
    enabled: bool,
    folder: Option<String>,
    format: Format,
    pattern: String,
    pending: i64,
    failed: i64,
    failure: Option<Error>,
    failed_meeting: Option<String>,
    failed_file: Option<String>,
}

impl AutoExport {
    pub(crate) fn new(data: PathBuf) -> Self {
        Self {
            data,
            selection: Mutex::new(None),
            writer: Arc::new(Mutex::new(())),
            #[cfg(test)]
            pause: std::sync::Mutex::new(None),
        }
    }

    async fn choose(&self, directory: Directory) -> Choice {
        let choice = Choice {
            id: Uuid::new_v4(),
            folder: directory.display(),
        };
        *self.selection.lock().await = Some((choice.id, directory));
        choice
    }

    async fn settings(&self, pool: &SqlitePool) -> Result<Settings> {
        let config = queue::config(pool).await?;
        let data = self.data.clone();
        let grant = config.grant_id.clone();
        let directory = tokio::task::spawn_blocking(move || {
            grant.and_then(|id| Directory::load(&data, &id).ok())
        })
        .await
        .map_err(|_| Error::Settings)?;
        // Keep the counts and recovery advice consistent if a retry finishes
        // while General is open. The optional join still returns one row at idle.
        let (pending, failed, failure, failed_meeting, failed_file) = sqlx::query_as(
            "SELECT (SELECT COUNT(*) FROM auto_export_jobs WHERE state IN ('queued', 'rendering')),
                    (SELECT COUNT(*) FROM auto_export_jobs WHERE state = 'failed'),
                    j.failure, m.title, f.filename
             FROM auto_export_settings s
             LEFT JOIN auto_export_jobs j ON j.rowid = (
                 SELECT rowid FROM auto_export_jobs WHERE state = 'failed' ORDER BY rowid LIMIT 1
             )
             LEFT JOIN meetings m ON m.id = j.meeting_id
             LEFT JOIN auto_export_files f ON f.meeting_id = j.meeting_id
                 AND f.directory_key = ? AND f.format = s.format
             WHERE s.id = 1",
        )
        .bind(directory.as_ref().map(Directory::key))
        .fetch_one(pool)
        .await?;
        Ok(Settings {
            version: config.version,
            enabled: config.grant_id.is_some(),
            folder: directory.map(|d| d.display()),
            format: config.format,
            pattern: config.pattern,
            pending,
            failed,
            failure,
            failed_meeting,
            failed_file,
        })
    }

    async fn save(&self, pool: &SqlitePool, change: Change) -> Result<()> {
        let mut config = queue::config(pool).await?;
        if config.version != change.version {
            return Err(Error::Settings);
        }
        let old = config.grant_id.clone();
        let mut folder_changed = false;
        if change.enabled {
            config.pattern = change.pattern.ok_or(Error::Pattern)?.trim().to_string();
            if !files::valid_pattern(&config.pattern) {
                return Err(Error::Pattern);
            }
            config.format = change.format.ok_or(Error::Settings)?;
            if let Some(id) = change.selection {
                // The folder probe may hang. Never make Turn off wait for it.
                let directory = self
                    .selection
                    .lock()
                    .await
                    .as_ref()
                    .filter(|(key, _)| *key == id)
                    .map(|(_, chosen)| chosen.clone())
                    .ok_or(Error::Selection)?;
                let grant = Uuid::new_v4();
                let data = self.data.clone();
                let previous = old.clone();
                #[cfg(test)]
                let pause = self.pause.lock().unwrap().take();
                // Reauthorizing the same folder rotates its grant but keeps
                // completed meetings eligible for later speaker updates.
                folder_changed = tokio::task::spawn_blocking(move || {
                    let prior = previous.and_then(|id| Directory::load(&data, &id).ok());
                    #[cfg(test)]
                    tests::pause_at(&pause, tests::Stage::Grant);
                    directory.grant(&data, grant)?;
                    Ok::<_, Error>(prior.as_ref() != Some(&directory))
                })
                .await
                .map_err(|_| Error::Settings)??;
                config.grant_id = Some(grant.to_string());
            } else if old.is_none() {
                return Err(Error::Selection);
            }
        } else {
            // Turning off never requires a reachable directory or a valid draft.
            config.grant_id = None;
        }
        let result = {
            let mut selection = self.selection.lock().await;
            // A different choice or a disable during the probe invalidates this
            // token. configure also compares the persisted settings version.
            if change.enabled
                && change
                    .selection
                    .is_some_and(|id| !selection.as_ref().is_some_and(|(key, _)| *key == id))
            {
                Err(Error::Selection)
            } else {
                let result = queue::configure(pool, &config, folder_changed).await;
                if result.is_ok() {
                    *selection = None;
                }
                result
            }
        };
        if config.grant_id != old {
            let unused = if result.is_ok() { old } else { config.grant_id };
            if let Some(id) = unused {
                let data = self.data.clone();
                let _ = tokio::task::spawn_blocking(move || Directory::revoke(&data, &id)).await;
            }
        }
        result
    }
}

#[cfg(test)]
mod tests;
