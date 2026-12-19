//! Dedicated projections. The app's global search also reads summaries and
//! the normal meeting model contains filesystem paths; neither is safe here.
use crate::access::{Allowed, Error, Grant, Meeting, Page, Result, Selection};
use crate::profile;
use crate::protocol::Tool;
use futures_util::TryStreamExt;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions, Connection, SqliteConnection};
use std::collections::HashMap;
use std::path::Path;
use std::time::{Duration, Instant};

pub(crate) const MAX_OFFSET: u32 = 100_000;
pub(crate) const MAX_TEXT_BYTES: u32 = 1_048_576;
const MAX_TOTAL_TEXT_BYTES: i64 = 32 * 1024 * 1024;
const SLICE_CHARS: usize = 1500;
const PAGE_BYTES: usize = 18 * 1024;
const CHOICE_PAGE: usize = 20;

async fn connect(root: &Path) -> Result<SqliteConnection> {
    let mut conn = SqliteConnectOptions::new()
        .filename(profile::database(root))
        .read_only(true)
        .create_if_missing(false)
        .pragma("query_only", "ON")
        .pragma("trusted_schema", "OFF")
        .pragma("temp_store", "MEMORY")
        .busy_timeout(Duration::from_millis(250))
        .disable_statement_logging()
        .connect()
        .await?;
    // Dropping an async timeout alone need not stop SQLite's worker.
    let deadline = Instant::now() + Duration::from_secs(2);
    conn.lock_handle()
        .await?
        .set_progress_handler(10_000, move || Instant::now() < deadline);
    Ok(conn)
}

async fn schema(conn: &mut SqliteConnection) -> Result<()> {
    let valid: bool = sqlx::query_scalar(
        "SELECT (SELECT count(*) FROM sqlite_schema WHERE type='table'
                 AND name IN ('meetings','transcripts','_sqlx_migrations')) = 3
         AND (SELECT count(*) FROM _sqlx_migrations WHERE success=1
              AND version IN (20250916100000,20251006000000,20251110000001)) = 3
         AND NOT EXISTS (SELECT 1 FROM _sqlx_migrations WHERE success<>1)",
    )
    .fetch_one(conn)
    .await?;
    if !valid {
        return Err(Error::Database);
    }
    Ok(())
}

// Keep the chooser's unrestricted scan separate: OR-ing it into the grant
// predicate prevents SQLite from looking up the approved primary keys.
fn metadata_sql(scoped: bool) -> String {
    let scope = if scoped {
        "id IN (SELECT value FROM json_each(?1))"
    } else {
        "?1 IS NULL"
    };
    format!(
        "SELECT rowid, id, title, created_at, updated_at FROM meetings
         WHERE {scope}
           AND CASE WHEN typeof(id)='text' AND octet_length(id) BETWEEN 1 AND 128
                 THEN instr(id, char(0)) END = 0
           AND typeof(updated_at)='text' AND octet_length(updated_at) <= 64
           AND CASE WHEN typeof(created_at)='text' AND octet_length(created_at) <= 64
                 THEN julianday(created_at) IS NOT NULL AND instr(created_at, char(0))=0 END
           AND CASE WHEN typeof(title)='text' AND octet_length(title) <= 1024
                 THEN instr(lower(title), lower(?2))>0 AND instr(title, char(0))=0 END
         ORDER BY julianday(created_at) DESC, id LIMIT ?3 OFFSET ?4"
    )
}

// Only the trusted desktop chooser uses `None`. An empty approved list must
// remain empty. Never reinterpret it as "all meetings".
async fn metadata(
    conn: &mut SqliteConnection,
    identity: &str,
    ids: Option<&[&str]>,
    query: &str,
    offset: u32,
) -> Result<Vec<Meeting>> {
    let selected = ids.map(|ids| json!(ids).to_string());
    let sql = metadata_sql(selected.is_some());
    let rows = sqlx::query_as::<_, (i64, String, String, String, String)>(&sql)
        .bind(selected)
        .bind(query)
        .bind(CHOICE_PAGE as i64 + 1)
        .bind(offset)
        .fetch_all(conn)
        .await?;
    Ok(rows
        .into_iter()
        .map(|(row, id, title, created_at, updated_at)| {
            // Protect the interval between the picker, confirmation and every
            // read. A replacement or renamed meeting must not inherit approval.
            let snapshot = json!([identity, row, id, title, created_at, updated_at]);
            let revision = format!("{:x}", Sha256::digest(snapshot.to_string().as_bytes()));
            Meeting {
                id,
                title,
                created_at,
                revision,
            }
        })
        .collect())
}

pub(crate) async fn choices(
    conn: &mut SqliteConnection,
    identity: &str,
    query: &str,
    offset: u32,
) -> Result<Page> {
    let mut meetings = metadata(conn, identity, None, query, offset).await?;
    let next = offset + CHOICE_PAGE as u32;
    let next_offset = (meetings.len() > CHOICE_PAGE && next <= MAX_OFFSET).then_some(next);
    meetings.truncate(CHOICE_PAGE);
    Ok(Page {
        meetings,
        next_offset,
    })
}

// Grouping by meeting first lets SQLite seek by meeting_id instead of
// scanning unrelated history in global rowid order. Within each meeting
// retain the exact rowid order used by existing grant digests.
const RECORDINGS_SQL: &str = "SELECT meeting_id, rowid,
            CASE WHEN typeof(id)='text' AND octet_length(id) BETWEEN 1 AND 128
                  AND typeof(transcript)='text'
                  AND typeof(audio_start_time) IN ('null','integer','real')
                  AND typeof(audio_end_time) IN ('null','integer','real')
                  AND CASE WHEN meeting_id IN (SELECT value FROM json_each(?2))
                    THEN speaker IS NULL OR (typeof(speaker)='text' AND octet_length(speaker)<=512)
                    ELSE 1 END
                 THEN id END, octet_length(transcript)
     FROM transcripts WHERE meeting_id IN (SELECT value FROM json_each(?1))
     ORDER BY meeting_id, rowid LIMIT ?3";

/// Re-transcription replaces transcript IDs. Hash every (rowid, ID) pair:
/// count and endpoints alone miss a replaced turn in the middle. Stream
/// identifiers and byte counts only, before lower() or substr() can process
/// a large field. Ordinary edits to approved text and labels stay visible.
async fn recordings(
    conn: &mut SqliteConnection,
    selections: &[&Selection],
) -> Result<HashMap<String, String>> {
    let ids: Vec<_> = selections
        .iter()
        .filter(|s| s.transcript)
        .map(|s| &s.id)
        .collect();
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let with_labels: Vec<_> = selections
        .iter()
        .filter(|s| s.speakers)
        .map(|s| &s.id)
        .collect();
    let mut digests: HashMap<_, _> = ids
        .iter()
        .map(|id| (id.to_string(), Sha256::new()))
        .collect();
    let mut rows = sqlx::query_as::<_, (String, i64, Option<String>, i64)>(RECORDINGS_SQL)
        .bind(json!(ids).to_string())
        .bind(json!(with_labels).to_string())
        .bind(MAX_OFFSET + 1)
        .fetch(conn);
    let mut total_bytes = 0;
    let mut count = 0;
    while let Some((meeting, rowid, id, bytes)) = rows.try_next().await? {
        count += 1;
        total_bytes += bytes;
        if count > MAX_OFFSET
            || bytes > i64::from(MAX_TEXT_BYTES)
            || total_bytes > MAX_TOTAL_TEXT_BYTES
        {
            return Err(Error::Database);
        }
        let digest = digests.get_mut(&meeting).ok_or(Error::Denied)?;
        let id = id.ok_or(Error::Database)?;
        digest.update(rowid.to_le_bytes());
        digest.update((id.len() as u16).to_le_bytes());
        digest.update(id.as_bytes());
    }
    Ok(digests
        .into_iter()
        .map(|(id, digest)| (id, format!("{:x}", digest.finalize())))
        .collect())
}

pub(crate) async fn review(
    conn: &mut SqliteConnection,
    identity: &str,
    selections: &[Selection],
) -> Result<(Vec<Meeting>, HashMap<String, String>)> {
    schema(conn).await?;
    let ids: Vec<_> = selections.iter().map(|s| s.id.as_str()).collect();
    let rows = metadata(conn, identity, Some(&ids), "", 0).await?;
    if rows.len() != selections.len()
        || selections.iter().any(|s| {
            !rows
                .iter()
                .any(|m| m.id == s.id && m.revision == s.revision)
        })
    {
        return Err(Error::Changed);
    }
    let stamps = recordings(conn, &selections.iter().collect::<Vec<_>>()).await?;
    Ok((rows, stamps))
}

pub(crate) async fn current(conn: &mut SqliteConnection, grant: &Grant) -> Result<Vec<Meeting>> {
    let ids: Vec<_> = grant
        .meetings
        .iter()
        .map(|m| m.selection.id.as_str())
        .collect();
    let mut rows = metadata(conn, &grant.profile, Some(&ids), "", 0).await?;
    rows.retain(|row| {
        grant
            .meetings
            .iter()
            .any(|m| m.selection.id == row.id && m.selection.revision == row.revision)
    });
    let selections: Vec<_> = grant
        .meetings
        .iter()
        .filter(|m| rows.iter().any(|r| r.id == m.selection.id))
        .map(|m| &m.selection)
        .collect();
    let stamps = recordings(conn, &selections).await?;
    rows.retain(|row| {
        grant
            .meetings
            .iter()
            .any(|m| m.selection.id == row.id && m.recording.as_ref() == stamps.get(&row.id))
    });
    Ok(rows)
}

struct Visible<'a> {
    meeting: &'a Meeting,
    access: &'a Allowed,
}

impl Visible<'_> {
    fn describe(&self) -> Value {
        json!({
            "meeting_id": self.access.reference,
            "title": self.meeting.title,
            "created_at": self.meeting.created_at,
            "transcript_available": self.access.selection.transcript,
            "speaker_labels_available": self.access.selection.speakers,
        })
    }
}

/// Each result may carry a character continuation *within* its row. Never
/// skip the remainder of a long turn when the JSON or character budget wins.
fn page(key: &str, rows: Vec<(Value, Option<u32>)>, offset: u32, limit: u32) -> Result<Value> {
    let mut output = Vec::new();
    let mut remaining = PAGE_BYTES;
    let mut next = None;
    let mut continuation = None;
    for (row, more_chars) in rows {
        let n = output.len() as u32;
        let bytes = serde_json::to_vec(&row).map_err(|_| Error::Database)?.len();
        if n >= limit || bytes > remaining {
            if n == 0 {
                return Err(Error::Database);
            }
            next = Some(offset + n);
            break;
        }
        remaining -= bytes;
        output.push(row);
        if more_chars.is_some() {
            next = Some(offset + n);
            continuation = more_chars;
            break;
        }
    }
    let mut result = json!({ (key): output, "next_offset": next });
    if let Some(chars) = continuation {
        result["next_char_offset"] = json!(chars);
    }
    Ok(result)
}

async fn transcript(
    conn: &mut SqliteConnection,
    item: &Visible<'_>,
    offset: u32,
    limit: u32,
    chars: u32,
) -> Result<Value> {
    if !item.access.selection.transcript {
        return Err(Error::Denied);
    }
    // A continuation applies to the first row only. Its following page starts
    // at the next whole turn. Sort rowids first so a deep offset cannot build
    // a temporary table full of transcript text. Drive the final lookup
    // from the bounded page so SQLite cannot scan the whole table to join it.
    let limit = if chars > 0 { 1 } else { limit };
    let rows = sqlx::query_as::<_, (Option<String>, Option<f64>, Option<f64>, Option<String>)>(
        "WITH page AS MATERIALIZED (
            SELECT rowid AS rid FROM transcripts WHERE meeting_id=?1
            ORDER BY audio_start_time, rowid LIMIT ?2 OFFSET ?3
         )
         SELECT CASE WHEN instr(t.transcript, char(0))=0 THEN substr(t.transcript, ?4, ?5) END,
                t.audio_start_time, t.audio_end_time,
                CASE WHEN ?6 THEN t.speaker END
         FROM page CROSS JOIN transcripts t WHERE t.rowid=page.rid
         ORDER BY t.audio_start_time, t.rowid",
    )
    .bind(&item.meeting.id)
    .bind(limit + 1)
    .bind(offset)
    .bind(chars + 1)
    .bind(SLICE_CHARS as i64 + 1)
    .bind(item.access.selection.speakers)
    .fetch_all(conn)
    .await?;
    let mut segments = Vec::new();
    for (text, start, end, speaker) in rows {
        // SQLite substr() stops at NUL. Never claim the truncated prefix is
        // the complete transcript of a malformed imported row.
        let mut text = text.ok_or(Error::Database)?;
        let more = text.char_indices().nth(SLICE_CHARS).map(|(byte, _)| {
            text.truncate(byte);
            chars + SLICE_CHARS as u32
        });
        let mut row = json!({"text": text, "start_seconds": start, "end_seconds": end});
        if item.access.selection.speakers {
            row["speaker"] = json!(speaker);
        }
        segments.push((row, more));
    }
    page("segments", segments, offset, limit)
}

// The bound array is already in metadata order (newest first, then ID).
// CROSS JOIN drives both lookups from bounded inputs (1–20 approved IDs,
// then at most 21 rowids), even for skewed SQLite statistics. The WHERE
// enables index seeks; CASE also keeps lower()/instr() off unrelated text
// when the app has not installed the index yet.
const SEARCH_SQL: &str = "WITH page AS MATERIALIZED (
        SELECT t.rowid AS rid, approved.key AS position,
               CASE WHEN t.meeting_id=approved.value
                 THEN instr(lower(t.transcript), lower(?2)) END AS hit
        FROM json_each(?1) approved CROSS JOIN transcripts t
        WHERE t.meeting_id=approved.value AND hit > 0
        ORDER BY position, t.audio_start_time, t.rowid LIMIT ?3 OFFSET ?4
     )
     SELECT t.meeting_id, CASE WHEN instr(t.transcript, char(0))=0
            THEN substr(t.transcript, max(1, page.hit - 60), 240) END,
            t.audio_start_time,
            CASE WHEN t.meeting_id IN (SELECT value FROM json_each(?5)) THEN t.speaker END
     FROM page CROSS JOIN transcripts t WHERE t.rowid=page.rid
     ORDER BY page.position, t.audio_start_time, t.rowid";

async fn search(
    conn: &mut SqliteConnection,
    visible: &[Visible<'_>],
    meeting_id: Option<&str>,
    query: &str,
    offset: u32,
    limit: u32,
) -> Result<Value> {
    let selected: Vec<_> = visible
        .iter()
        .filter(|item| {
            item.access.selection.transcript
                && meeting_id.map_or(true, |id| id == item.access.reference)
        })
        .collect();
    if selected.is_empty() {
        return Err(Error::Denied);
    }
    let ids: Vec<_> = selected.iter().map(|item| &item.meeting.id).collect();
    let labels: Vec<_> = selected
        .iter()
        .filter(|item| item.access.selection.speakers)
        .map(|item| &item.meeting.id)
        .collect();
    // instr treats quotes, %, _ and FTS operators literally.
    let rows =
        sqlx::query_as::<_, (String, Option<String>, Option<f64>, Option<String>)>(SEARCH_SQL)
            .bind(json!(ids).to_string())
            .bind(query)
            .bind(limit + 1)
            .bind(offset)
            .bind(json!(labels).to_string())
            .fetch_all(conn)
            .await?;
    let mut results = Vec::new();
    for (id, snippet, start, speaker) in rows {
        let item = selected
            .iter()
            .find(|item| item.meeting.id == id)
            .ok_or(Error::Denied)?;
        let mut row = item.describe();
        row["snippet"] = json!(snippet.ok_or(Error::Database)?);
        row["start_seconds"] = json!(start);
        if item.access.selection.speakers {
            row["speaker"] = json!(speaker);
        }
        results.push((row, None));
    }
    page("matches", results, offset, limit)
}

async fn run(
    conn: &mut SqliteConnection,
    grant: &Grant,
    rows: &[Meeting],
    tool: Tool,
) -> Result<Value> {
    let visible: Vec<_> = rows
        .iter()
        .filter_map(|meeting| {
            let access = grant
                .meetings
                .iter()
                .find(|item| item.selection.id == meeting.id)?;
            Some(Visible { meeting, access })
        })
        .collect();
    let find = |id: &str| {
        visible
            .iter()
            .find(|item| item.access.reference == id)
            .ok_or(Error::Denied)
    };
    match tool {
        Tool::List {
            title,
            limit,
            offset,
        } => {
            let title = title.to_lowercase();
            let rows = visible
                .iter()
                .filter(|item| item.meeting.title.to_lowercase().contains(&title))
                .skip(offset as usize)
                .map(|item| (item.describe(), None))
                .collect();
            page("meetings", rows, offset, limit)
        }
        Tool::Meeting(id) => {
            let item = find(&id)?;
            let mut result = item.describe();
            if item.access.selection.transcript {
                let (count, duration): (i64, Option<f64>) = sqlx::query_as(
                    "SELECT count(*), max(audio_end_time) FROM transcripts WHERE meeting_id=?",
                )
                .bind(&item.meeting.id)
                .fetch_one(conn)
                .await?;
                result["segment_count"] = json!(count);
                result["duration_seconds"] = json!(duration);
            }
            Ok(result)
        }
        Tool::Transcript {
            id,
            offset,
            limit,
            chars,
        } => transcript(conn, find(&id)?, offset, limit, chars).await,
        Tool::Search {
            id,
            query,
            offset,
            limit,
        } => search(conn, &visible, id.as_deref(), &query, offset, limit).await,
    }
}

pub(crate) async fn call(root: &Path, grant: &Grant, tool: Tool) -> Result<Value> {
    // Reject out-of-scope tool calls even before opening SQLite. A client
    // cannot use a guessed or title-only ID to probe the database's state.
    let permitted = grant.meetings.iter().any(|item| match &tool {
        Tool::List { .. } => true,
        Tool::Meeting(id) => *id == item.reference,
        Tool::Transcript { id, .. } => item.selection.transcript && *id == item.reference,
        Tool::Search { id, .. } => {
            item.selection.transcript && id.as_ref().map_or(true, |id| *id == item.reference)
        }
    });
    if !permitted {
        return Err(Error::Denied);
    }
    let mut conn = connect(root).await?;
    let version: i64 = sqlx::query_scalar("PRAGMA data_version")
        .fetch_one(&mut conn)
        .await?;
    let mut tx = conn.begin().await?;
    schema(&mut tx).await?;
    let rows = current(&mut tx, grant).await?;
    let result = run(&mut tx, grant, &rows, tool).await?;
    tx.commit().await?;
    // Don't release the old snapshot if a meeting was removed or replaced
    // during the read. A concurrent save to a different meeting is harmless.
    let after: i64 = sqlx::query_scalar("PRAGMA data_version")
        .fetch_one(&mut conn)
        .await?;
    if after != version {
        let mut tx = conn.begin().await?;
        let fresh = current(&mut tx, grant).await?;
        tx.commit().await?;
        if rows
            .iter()
            .any(|row| !fresh.iter().any(|m| m.revision == row.revision))
            || sqlx::query_scalar::<_, i64>("PRAGMA data_version")
                .fetch_one(&mut conn)
                .await?
                != after
        {
            return Err(Error::Denied);
        }
    }
    conn.close().await?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn indexed_small_grants_skip_unrelated_history() {
        // Exercise both the most skewed statistics and the maximum grant.
        for count in [1, 20] {
            let ids: Vec<_> = (0..count).map(|n| format!("tiny-{n:02}")).collect();
            check_indexed_grant(&ids).await;
        }
    }

    async fn check_indexed_grant(ids: &[String]) {
        let dir = tempfile::tempdir().unwrap();
        let mut owner = SqliteConnectOptions::new()
            .filename(profile::database(dir.path()))
            .create_if_missing(true)
            .connect()
            .await
            .unwrap();
        sqlx::migrate!("../frontend/src-tauri/migrations")
            .run(&mut owner)
            .await
            .unwrap();
        // A fresh desktop install must supply the full meeting lookup before
        // any fixtures are written. The standalone reader cannot repair it.
        let columns = sqlx::query_scalar::<_, String>(
            "SELECT col.name FROM pragma_index_list('transcripts') idx
             CROSS JOIN pragma_index_info(idx.name) col
             WHERE idx.name='idx_transcripts_meeting_id' AND idx.partial=0
             ORDER BY col.seqno",
        )
        .fetch_all(&mut owner)
        .await
        .unwrap();
        assert_eq!(columns, ["meeting_id"]);
        sqlx::raw_sql(
            "WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<50000)
             INSERT INTO meetings(id,title,created_at,updated_at)
               SELECT 'private-'||n,'Hidden','2026-06-02','t' FROM seq;
             WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<50000)
             INSERT INTO transcripts(id,meeting_id,transcript,timestamp,audio_start_time)
               SELECT 'other-'||n,'private-1','PRIVATE %_','t',n FROM seq;",
        )
        .execute(&mut owner)
        .await
        .unwrap();
        let unrelated: (i64, i64) = sqlx::query_as(
            "SELECT (SELECT count(*) FROM meetings), (SELECT count(*) FROM transcripts)",
        )
        .fetch_one(&mut owner)
        .await
        .unwrap();
        assert_eq!(unrelated, (50_000, 50_000));
        let selected = json!(ids).to_string();
        sqlx::query(
            "INSERT INTO meetings(id,title,created_at,updated_at)
             SELECT value,'Meeting '||key,'2026-06-01','t' FROM json_each(?)",
        )
        .bind(&selected)
        .execute(&mut owner)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO transcripts(id,meeting_id,transcript,timestamp,audio_start_time,speaker)
             SELECT 'turn-'||key,value,'Approved %_ '||key,'t',1,
                    CASE WHEN key % 2 = 1 THEN 'Shared' ELSE 'PRIVATE_LABEL' END FROM json_each(?)",
        )
        .bind(&selected)
        .execute(&mut owner)
        .await
        .unwrap();
        let ids: Vec<_> = ids.iter().map(String::as_str).collect();
        println!("Before ANALYZE");
        assert_indexed_lookups(connect(dir.path()).await.unwrap(), &ids).await;
        // Statistics for one very large meeting can make SQLite prefer a
        // scan. Reopen the reader to pick up the new statistics.
        sqlx::query("ANALYZE").execute(&mut owner).await.unwrap();
        owner.close().await.unwrap();
        println!("After ANALYZE");
        assert_indexed_lookups(connect(dir.path()).await.unwrap(), &ids).await;
    }

    async fn assert_indexed_lookups(mut conn: SqliteConnection, ids: &[&str]) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        // Match call()'s schema check before counting the individual reads.
        schema(&mut conn).await.unwrap();
        let steps = Arc::new(AtomicUsize::new(0));
        let counted = steps.clone();
        conn.lock_handle()
            .await
            .unwrap()
            .set_progress_handler(1, move || {
                counted.fetch_add(1, Ordering::Relaxed);
                true
            });
        let meetings = metadata(&mut conn, "fixture", Some(ids), "", 0)
            .await
            .unwrap();
        let metadata_steps = steps.swap(0, Ordering::Relaxed);
        assert_eq!(meetings.len(), ids.len());
        let selections: Vec<_> = meetings
            .iter()
            .enumerate()
            .map(|(i, meeting)| Selection {
                id: meeting.id.clone(),
                revision: meeting.revision.clone(),
                transcript: true,
                speakers: i % 2 == 1,
            })
            .collect();
        let mut stamps = recordings(&mut conn, &selections.iter().collect::<Vec<_>>())
            .await
            .unwrap();
        let validation_steps = steps.swap(0, Ordering::Relaxed);
        let allowed: Vec<_> = selections
            .into_iter()
            .enumerate()
            .map(|(i, selection)| Allowed {
                recording: stamps.remove(&selection.id),
                selection,
                reference: format!("{i:032x}"),
            })
            .collect();
        assert!(allowed.iter().all(|item| item.recording.is_some()));
        let visible: Vec<_> = meetings
            .iter()
            .zip(&allowed)
            .map(|(meeting, access)| Visible { meeting, access })
            .collect();
        let result = search(&mut conn, &visible, None, "%_", 0, 20)
            .await
            .unwrap();
        let search_steps = steps.swap(0, Ordering::Relaxed);
        let matches = result["matches"].as_array().unwrap();
        assert_eq!(matches.len(), ids.len());
        assert!(result["next_offset"].is_null());
        for (i, row) in matches.iter().enumerate() {
            assert_eq!(row["meeting_id"], allowed[i].reference);
            assert_eq!(row["title"], format!("Meeting {i}"));
            assert_eq!(row["snippet"], format!("Approved %_ {i}"));
            if i % 2 == 1 {
                assert_eq!(row["speaker"], "Shared");
            } else {
                assert!(row.get("speaker").is_none());
            }
        }
        assert!(!result.to_string().contains("PRIVATE"));
        let page = transcript(&mut conn, &visible[0], 0, 10, 0).await.unwrap();
        let transcript_steps = steps.swap(0, Ordering::Relaxed);
        assert_eq!(page["segments"][0]["text"], "Approved %_ 0");
        assert!(!page.to_string().contains("PRIVATE"));
        println!("SQLite VM instructions: selected={}, metadata={metadata_steps}, validation={validation_steps}, search={search_steps}, transcript={transcript_steps}", ids.len());
        for (sql, table, key) in [
            (metadata_sql(true).as_str(), "meetings", "id"),
            (RECORDINGS_SQL, "transcripts", "meeting_id"),
            (SEARCH_SQL, "t", "meeting_id"),
        ] {
            let plan =
                sqlx::query_as::<_, (i64, i64, i64, String)>(&format!("EXPLAIN QUERY PLAN {sql}"))
                    .fetch_all(&mut conn)
                    .await
                    .unwrap();
            // Check the lookup key independently of the desktop index name.
            let details: Vec<_> = plan.into_iter().map(|row| row.3).collect();
            println!("{table}: {details:?}");
            assert!(!details
                .iter()
                .any(|line| line.split_whitespace().take(2).eq(["SCAN", table])));
            assert!(details.iter().any(|line| {
                line.starts_with(&format!("SEARCH {table} USING "))
                    && line.contains(&format!("({key}=?)"))
            }));
        }
        for count in [
            metadata_steps,
            validation_steps,
            search_steps,
            transcript_steps,
        ] {
            assert!(
                (1..5_000).contains(&count),
                "SQLite VM instructions: {count}"
            );
        }
        assert!(metadata(&mut conn, "fixture", Some(&[]), "", 0)
            .await
            .unwrap()
            .is_empty());
        conn.close().await.unwrap();
    }

    #[tokio::test]
    async fn title_only_and_unknown_references_are_denied_before_database_open() {
        let dir = tempfile::tempdir().unwrap();
        let (_, grant) = crate::access::tests::granted(dir.path(), 0);
        let id = grant.meetings[0].reference.clone();
        std::fs::remove_file(profile::database(dir.path())).unwrap();
        for tool in [
            Tool::Meeting("f".repeat(32)),
            Tool::Transcript {
                id: id.clone(),
                offset: 0,
                limit: 1,
                chars: 0,
            },
            Tool::Search {
                id: Some(id),
                query: "x".into(),
                offset: 0,
                limit: 1,
            },
            Tool::Search {
                id: None,
                query: "x".into(),
                offset: 0,
                limit: 1,
            },
        ] {
            assert_eq!(call(dir.path(), &grant, tool).await, Err(Error::Denied));
        }
        assert!(!profile::database(dir.path()).exists());
        crate::access::revoke(dir.path()).unwrap();
    }

    #[tokio::test]
    async fn reader_cannot_create_migrate_or_write_even_without_query_only() {
        let dir = tempfile::tempdir().unwrap();
        assert!(connect(dir.path()).await.is_err());
        let file = profile::database(dir.path());
        assert!(!file.exists());
        let mut owner = SqliteConnectOptions::new()
            .filename(&file)
            .create_if_missing(true)
            .connect()
            .await
            .unwrap();
        let mut reader = connect(dir.path()).await.unwrap();
        assert!(schema(&mut reader).await.is_err());
        sqlx::migrate!("../frontend/src-tauri/migrations")
            .run(&mut owner)
            .await
            .unwrap();
        schema(&mut reader).await.unwrap();
        let only: i64 = sqlx::query_scalar("PRAGMA query_only")
            .fetch_one(&mut reader)
            .await
            .unwrap();
        assert_eq!(only, 1);
        sqlx::query("PRAGMA query_only=OFF")
            .execute(&mut reader)
            .await
            .unwrap();
        assert!(sqlx::query("DROP TABLE meetings")
            .execute(&mut reader)
            .await
            .is_err());
        assert!(sqlx::query("SELECT * FROM meetings")
            .fetch_all(&mut owner)
            .await
            .is_ok());
        sqlx::query("DELETE FROM _sqlx_migrations WHERE version=20251110000001")
            .execute(&mut owner)
            .await
            .unwrap();
        assert!(schema(&mut reader).await.is_err());
        reader.close().await.unwrap();
        owner.close().await.unwrap();
    }

    #[test]
    fn response_budget_continues_at_the_first_unreturned_row() {
        let rows = (0..20)
            .map(|_| (json!({"text": "\u{1}".repeat(1500)}), None))
            .collect();
        let value = page("segments", rows, 9, 20).unwrap();
        assert_eq!(value["segments"].as_array().unwrap().len(), 2);
        assert_eq!(value["next_offset"], 11);
        assert!(value.to_string().len() < PAGE_BYTES + 100);
    }
}
