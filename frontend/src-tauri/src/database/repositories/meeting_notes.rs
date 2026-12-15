//! The user's own notes for a meeting, written during or after the call. They
//! sit above the AI summary in the meeting document and are never touched by
//! summary generation.

use serde::Serialize;
use sqlx::SqlitePool;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingNotes {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub markdown: Option<String>,
    /// BlockNote document, kept so formatting round-trips exactly.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub json: Option<serde_json::Value>,
    pub updated_at: String,
}

pub struct MeetingNotesRepository;

impl MeetingNotesRepository {
    pub async fn get(
        pool: &SqlitePool,
        meeting_id: &str,
        for_export: bool,
    ) -> Result<Option<MeetingNotes>, sqlx::Error> {
        let row = sqlx::query_as::<_, (Option<String>, Option<String>, String)>(
            "SELECT notes_markdown, notes_json, updated_at FROM meeting_notes WHERE meeting_id = ?",
        )
        .bind(meeting_id)
        .fetch_optional(pool)
        .await?;
        let Some((markdown, raw, updated_at)) = row else {
            return Ok(None);
        };
        // Export prefers Markdown, but if blocks are the only saved copy,
        // a decode failure must not look like a cleared notes row. The editor
        // still gets its usual best-effort representation.
        let blocks_required =
            for_export && markdown.as_deref().unwrap_or_default().trim().is_empty();
        let stored = raw.as_deref().filter(|text| !text.trim().is_empty());
        let json = match stored.map(serde_json::from_str).transpose() {
            Ok(value) => value,
            Err(_) if blocks_required => {
                return Err(sqlx::Error::Protocol("Unreadable saved notes.".into()));
            }
            Err(_) => None,
        };
        Ok(Some(MeetingNotes {
            markdown,
            json,
            updated_at,
        }))
    }

    pub async fn save(
        pool: &SqlitePool,
        meeting_id: &str,
        markdown: Option<String>,
        json: Option<serde_json::Value>,
    ) -> Result<(), sqlx::Error> {
        let exists: Option<String> = sqlx::query_scalar("SELECT id FROM meetings WHERE id = ?")
            .bind(meeting_id)
            .fetch_optional(pool)
            .await?;
        if exists.is_none() {
            return Err(sqlx::Error::RowNotFound);
        }
        let markdown = markdown.filter(|text| !text.trim().is_empty());
        let json = json.filter(|value| !value.is_null()).map(|value| value.to_string());
        sqlx::query(
            "INSERT INTO meeting_notes (meeting_id, notes_markdown, notes_json, created_at, updated_at) \
             VALUES (?, ?, ?, datetime('now'), datetime('now')) \
             ON CONFLICT(meeting_id) DO UPDATE SET notes_markdown = excluded.notes_markdown, \
                 notes_json = excluded.notes_json, updated_at = excluded.updated_at",
        )
        .bind(meeting_id)
        .bind(markdown)
        .bind(json)
        .execute(pool)
        .await?;
        Ok(())
    }
}

#[tauri::command]
pub async fn api_get_meeting_notes(
    state: tauri::State<'_, crate::state::AppState>,
    meeting_id: String,
    for_export: Option<bool>,
) -> Result<Option<MeetingNotes>, String> {
    MeetingNotesRepository::get(
        state.db_manager.pool(),
        &meeting_id,
        for_export.unwrap_or(false),
    )
    .await
    .map_err(|error| format!("Failed to load notes: {}", error))
}

#[tauri::command]
pub async fn api_save_meeting_notes(
    state: tauri::State<'_, crate::state::AppState>,
    meeting_id: String,
    markdown: Option<String>,
    json: Option<serde_json::Value>,
) -> Result<(), String> {
    MeetingNotesRepository::save(state.db_manager.pool(), &meeting_id, markdown, json)
        .await
        .map_err(|error| match error {
            sqlx::Error::RowNotFound => "Meeting not found".to_string(),
            other => format!("Failed to save notes: {}", other),
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn meeting_export_notes_distinguish_corrupt_blocks_from_empty_notes() {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::migrate!("./migrations").run(&pool).await.unwrap();
        sqlx::raw_sql(
            r#"INSERT INTO meetings(id, title, created_at, updated_at)
               SELECT value, 'Synthetic', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
               FROM json_each('["damaged","fallback","empty","blocks"]');
               INSERT INTO meeting_notes(meeting_id, notes_markdown, notes_json, created_at, updated_at)
               VALUES ('damaged', '  ', '[{"content":"fixture"', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
                      ('fallback', 'Readable', '[{', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
                      ('empty', NULL, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
                      ('blocks', NULL, '[{"content":"Saved"}]', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
               PRAGMA query_only = ON;"#,
        )
        .execute(&pool)
        .await
        .unwrap();

        let read = |id, strict| MeetingNotesRepository::get(&pool, id, strict);
        assert!(read("missing", true).await.unwrap().is_none());
        assert!(read("empty", true).await.unwrap().unwrap().json.is_none());
        let editor = read("damaged", false).await.unwrap().unwrap();
        assert!(editor.json.is_none());
        let error = read("damaged", true).await.unwrap_err().to_string();
        assert!(error.contains("Unreadable saved notes") && !error.contains("fixture"));
        let fallback = read("fallback", true).await.unwrap().unwrap();
        assert_eq!(fallback.markdown.as_deref(), Some("Readable"));
        let blocks = read("blocks", true).await.unwrap().unwrap();
        assert_eq!(blocks.json.unwrap()[0]["content"], "Saved");
    }
}
