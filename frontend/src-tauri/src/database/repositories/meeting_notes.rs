//! The user's own notes for a meeting, written during or after the call. They
//! sit above the AI summary in the meeting document and are never touched by
//! summary generation.

use serde::{Deserialize, Serialize};
use sqlx::{SqliteConnection, SqlitePool};

#[derive(Debug, Deserialize)]
pub struct InitialMeetingNotes {
    pub markdown: Option<String>,
    pub json: Option<serde_json::Value>,
}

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
        require_readable: bool,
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
        // Editing and export cannot treat an unreadable only copy as a clear.
        // Other readers can still request the best-effort representation.
        let blocks_required =
            require_readable && markdown.as_deref().unwrap_or_default().trim().is_empty();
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
        // Check ownership in the write itself: even with foreign_keys off,
        // deletion cannot slip between a separate existence check and insert.
        let result = sqlx::query(
            "INSERT INTO meeting_notes (meeting_id, notes_markdown, notes_json, created_at, updated_at) \
             SELECT id, ?, ?, datetime('now'), datetime('now') FROM meetings WHERE id = ? \
             ON CONFLICT(meeting_id) DO UPDATE SET notes_markdown = excluded.notes_markdown, \
                 notes_json = excluded.notes_json, updated_at = excluded.updated_at",
        )
        .bind(markdown.filter(|text| !text.trim().is_empty()))
        .bind(json.filter(|value| !value.is_null()).map(|value| value.to_string()))
        .bind(meeting_id)
        .execute(pool)
        .await?;
        if result.rows_affected() == 0 {
            return Err(sqlx::Error::RowNotFound);
        }
        Ok(())
    }

    /// Only the creating transaction may seed notes. Never replace an existing edit.
    pub(super) async fn insert_initial(
        conn: &mut SqliteConnection,
        meeting_id: &str,
        notes: InitialMeetingNotes,
    ) -> Result<(), sqlx::Error> {
        let result = sqlx::query(
            "INSERT INTO meeting_notes (meeting_id, notes_markdown, notes_json, created_at, updated_at) \
             VALUES (?, ?, ?, datetime('now'), datetime('now'))",
        )
        .bind(meeting_id)
        .bind(notes.markdown.filter(|text| !text.trim().is_empty()))
        .bind(notes.json.map(|value| value.to_string()))
        .execute(conn)
        .await?;
        if result.rows_affected() != 1 {
            return Err(sqlx::Error::Protocol("Initial notes were not saved".into()));
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn api_get_meeting_notes(
    state: tauri::State<'_, crate::state::AppState>,
    meeting_id: String,
    for_export: Option<bool>,
    for_edit: Option<bool>,
) -> Result<Option<MeetingNotes>, String> {
    MeetingNotesRepository::get(
        state.db_manager.pool(),
        &meeting_id,
        for_export.unwrap_or(false) || for_edit.unwrap_or(false),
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
        let preview = read("damaged", false).await.unwrap().unwrap();
        assert!(preview.json.is_none());
        let error = read("damaged", true).await.unwrap_err().to_string();
        assert!(error.contains("Unreadable saved notes") && !error.contains("fixture"));
        let fallback = read("fallback", true).await.unwrap().unwrap();
        assert_eq!(fallback.markdown.as_deref(), Some("Readable"));
        let blocks = read("blocks", true).await.unwrap().unwrap();
        assert_eq!(blocks.json.unwrap()[0]["content"], "Saved");
    }

    #[tokio::test]
    async fn meeting_notes_editor_read_preserves_missing_cleared_legacy_and_damaged_rows() {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::migrate!("./migrations").run(&pool).await.unwrap();
        sqlx::raw_sql(
            "INSERT INTO meetings(id, title, created_at, updated_at)
             VALUES ('m', 'Synthetic', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);"
        ).execute(&pool).await.unwrap();
        let read = || MeetingNotesRepository::get(&pool, "m", true);
        assert!(read().await.unwrap().is_none());
        MeetingNotesRepository::save(&pool, "m", None, None).await.unwrap();
        let cleared = read().await.unwrap().unwrap();
        assert!(cleared.markdown.is_none() && cleared.json.is_none());
        for raw in ["", "  ", "null", "[]", r#"[{"content":"Saved"}]"#] {
            sqlx::query("UPDATE meeting_notes SET notes_json = ?")
                .bind(raw).execute(&pool).await.unwrap();
            assert!(read().await.unwrap().is_some());
        }
        sqlx::query("UPDATE meeting_notes SET notes_json = '[{'").execute(&pool).await.unwrap();
        assert!(read().await.is_err());
        let raw: String = sqlx::query_scalar("SELECT notes_json FROM meeting_notes")
            .fetch_one(&pool).await.unwrap();
        assert_eq!(raw, "[{");
        sqlx::query("UPDATE meeting_notes SET notes_markdown = 'Backup'").execute(&pool).await.unwrap();
        let fallback = read().await.unwrap().unwrap();
        assert_eq!(fallback.markdown.as_deref(), Some("Backup"));
        assert!(fallback.json.is_none());
    }
}
