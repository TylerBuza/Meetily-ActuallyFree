use super::llm_client::{LLMProvider, RequestPolicy, SummaryError};
use crate::database::{
    models::SummaryProcess,
    repositories::{setting::SettingsRepository, summary::SummaryProcessesRepository},
};
use once_cell::sync::Lazy;
use serde_json::{json, Value};
use sqlx::SqlitePool;
use std::{collections::HashMap, sync::Mutex, time::Duration};
use tokio_util::sync::CancellationToken;

struct ActiveRun {
    id: String,
    uses_http: bool,
    // Taken when the worker claims the terminal write. Keep the reservation
    // until after commit and event dispatch, even when Stop is too late.
    cancellable: Option<CancellationToken>,
}

static RUNS: Lazy<Mutex<HashMap<String, ActiveRun>>> = Lazy::new(Default::default);

/// Release the deleted row's HTTP request, even if it has no deadline. Local
/// providers must drain normally: Built-in AI shares an untagged reply stream.
pub(crate) fn cancel_deleted_meeting(meeting_id: &str, process_id: &str) {
    let runs = RUNS.lock().unwrap();
    if let Some(token) = runs
        .get(meeting_id)
        .filter(|run| run.id == process_id && run.uses_http)
        .and_then(|run| run.cancellable.as_ref())
    {
        token.cancel();
    }
}

pub(super) struct SummaryRun {
    pub meeting_id: String,
    pub id: String,
    token: CancellationToken,
    timeout: Option<Duration>,
}

pub(super) struct GeneratedSummary {
    pub data: Value,
    pub title: Option<String>,
    pub chunks: i64,
    pub seconds: f64,
}

#[derive(Debug, PartialEq)]
pub(super) enum Outcome {
    Completed(Value),
    Failed(String),
    Cancelled,
}

impl SummaryRun {
    pub async fn start(
        pool: &SqlitePool,
        meeting_id: &str,
        provider: &LLMProvider,
    ) -> Result<Self, String> {
        // A later settings save applies only to the next run, never to
        // subsequent chunks or language passes of an accepted job.
        let uses_http = match provider {
            LLMProvider::BuiltInAI | LLMProvider::ClaudeCli => false,
            LLMProvider::OpenAI
            | LLMProvider::Claude
            | LLMProvider::Groq
            | LLMProvider::Ollama
            | LLMProvider::OpenRouter
            | LLMProvider::CustomOpenAI => true,
        };
        let timeout = if uses_http {
            SettingsRepository::get_summary_timeout(pool)
                .await
                .map_err(|e| format!("Could not read summary request timeout: {e}"))?
                .duration()
        } else {
            None
        };
        let mut runs = RUNS.lock().unwrap();
        if runs.contains_key(meeting_id) {
            return Err("Summary generation is already active for this meeting".into());
        }
        let run = Self {
            meeting_id: meeting_id.to_owned(),
            id: uuid::Uuid::new_v4().to_string(),
            token: CancellationToken::new(),
            timeout,
        };
        runs.insert(
            meeting_id.to_owned(),
            ActiveRun {
                id: run.id.clone(),
                uses_http,
                cancellable: Some(run.token.clone()),
            },
        );
        Ok(run)
    }

    pub fn policy(&self) -> RequestPolicy<'_> {
        RequestPolicy {
            timeout: self.timeout,
            cancellation: Some(&self.token),
        }
    }

    pub fn progress(&self, stage: &str, message: &str) -> Value {
        json!({
            "meetingId": self.meeting_id,
            "processId": self.id,
            "stage": stage,
            "message": message,
            "data": null,
        })
    }

    pub fn terminal_event(&self, outcome: Outcome) -> Value {
        match outcome {
            Outcome::Completed(data) => {
                let mut event = self.progress("completed", "Summary ready");
                event["data"] = data;
                event
            }
            Outcome::Cancelled => self.progress("cancelled", "Summary generation cancelled"),
            Outcome::Failed(message) => self.progress("error", &message),
        }
    }

    /// Stop and finish linearize under the same short lock. Only the worker
    /// writes to SQLite; no lock is held over I/O.
    pub fn cancel(meeting_id: &str, process_id: &str) -> bool {
        let runs = RUNS.lock().unwrap();
        let Some(token) = runs
            .get(meeting_id)
            .filter(|run| run.id == process_id)
            .and_then(|run| run.cancellable.as_ref())
        else {
            return false;
        };
        token.cancel();
        true
    }

    pub async fn finish(
        &self,
        pool: &SqlitePool,
        result: Result<GeneratedSummary, SummaryError>,
    ) -> Result<Option<Outcome>, sqlx::Error> {
        let Some(token) = RUNS
            .lock()
            .unwrap()
            .get_mut(&self.meeting_id)
            .filter(|run| run.id == self.id)
            .and_then(|run| run.cancellable.take())
        else {
            return Ok(None);
        };
        let result = if token.is_cancelled() {
            Err(SummaryError::Cancelled)
        } else {
            result
        };
        let failure = match result {
            Ok(summary) => {
                match SummaryProcessesRepository::update_process_completed(
                    pool,
                    &self.meeting_id,
                    &self.id,
                    &summary.data,
                    summary.title.as_deref(),
                    summary.chunks,
                    summary.seconds,
                )
                .await
                {
                    Ok(accepted) => return Ok(accepted.then_some(Outcome::Completed(summary.data))),
                    Err(e) => Some(format!("Failed to save summary: {e}")),
                }
            }
            Err(SummaryError::Cancelled) => None,
            Err(error) => Some(error.to_string()),
        };
        let accepted = SummaryProcessesRepository::finish_unsuccessful(
            pool,
            &self.meeting_id,
            Some(&self.id),
            failure.as_deref(),
        )
        .await?;
        Ok(accepted.then(|| failure.map_or(Outcome::Cancelled, Outcome::Failed)))
    }

    pub async fn status(
        pool: &SqlitePool,
        meeting_id: &str,
    ) -> Result<Option<SummaryProcess>, sqlx::Error> {
        let snapshot = SummaryProcessesRepository::get_summary_data(pool, meeting_id).await?;
        if let Some(owner) = RUNS.lock().unwrap().get(meeting_id) {
            // A WebView reload can land between reservation and the pending
            // upsert. Retry rather than settling the new view on an old result
            // (or reporting idle and automatically starting a second run).
            if snapshot.as_ref().and_then(|row| row.process_id.as_ref()) != Some(&owner.id) {
                return Err(sqlx::Error::Protocol(
                    "Summary submission is still being initialized. Please retry.".into(),
                ));
            }
            return Ok(snapshot);
        }
        if let Some(row) = &snapshot {
            let pending = matches!(
                row.status.to_lowercase().as_str(),
                "pending" | "processing" | "summarizing"
            );
            if pending {
                // A WebView reload keeps the native run; an app restart does
                // not. Guard the repair against a concurrent finish or retry.
                SummaryProcessesRepository::finish_unsuccessful(
                    pool,
                    meeting_id,
                    row.process_id.as_deref(),
                    Some("Summary generation was interrupted. Please try again."),
                )
                .await?;
                return SummaryProcessesRepository::get_summary_data(pool, meeting_id).await;
            }
        }
        Ok(snapshot)
    }
}

impl Drop for SummaryRun {
    fn drop(&mut self) {
        let mut runs = RUNS.lock().unwrap();
        if runs
            .get(&self.meeting_id)
            .is_some_and(|run| run.id == self.id)
        {
            runs.remove(&self.meeting_id);
        }
    }
}

#[cfg(test)]
mod tests;
