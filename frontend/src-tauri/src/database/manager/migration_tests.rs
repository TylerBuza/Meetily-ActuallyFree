use super::*;
use sqlx::migrate::Migration;
use std::borrow::Cow;

const INITIAL: i64 = 20250916100000;
const FIRST_PINNED_AFTER_PEOPLE: i64 = 20260822000000;
const V025_LAST: i64 = 20261214000000;
const V026_FIRST_NEW: i64 = 20261219172900;
const V026_LAST: i64 = 20261219183130;
const UNKNOWN: i64 = 20261219999999;

fn with_sql(migration: &Migration, sql: String) -> Migration {
    Migration::new(
        migration.version,
        migration.description.clone(),
        migration.migration_type,
        Cow::Owned(sql),
        migration.no_tx,
    )
}

fn v025_migrator(uses_crlf: impl Fn(i64) -> bool) -> Migrator {
    let migrations = MIGRATOR
        .iter()
        .take_while(|migration| migration.version <= V025_LAST)
        .map(|migration| {
            if uses_crlf(migration.version) {
                with_sql(migration, migration.sql.replace('\n', "\r\n"))
            } else {
                migration.clone()
            }
        })
        .collect();
    Migrator {
        migrations: Cow::Owned(migrations),
        ..Migrator::DEFAULT
    }
}

type LedgerRow = (i64, String, String, i64, Vec<u8>, i64);

async fn ledger(conn: &mut SqliteConnection) -> Vec<LedgerRow> {
    sqlx::query_as(
        "SELECT version, description, installed_on, success, checksum, execution_time \
         FROM _sqlx_migrations ORDER BY version",
    )
    .fetch_all(conn)
    .await
    .unwrap()
}

async fn seed_meeting(conn: &mut SqliteConnection) {
    sqlx::raw_sql(
        "INSERT INTO meetings (id, title, created_at, updated_at)
           VALUES ('meeting', 'Synthetic meeting', '2026-08-04', '2026-08-04');
         INSERT INTO transcripts (id, meeting_id, transcript, timestamp, speaker)
           VALUES ('line', 'meeting', 'Synthetic transcript', '2026-08-04', 'Guest');
         INSERT INTO meeting_notes (meeting_id, notes_markdown, created_at, updated_at)
           VALUES ('meeting', 'Synthetic notes', '2026-08-04', '2026-08-04');
         INSERT INTO people (id, display_name, normalized_name, created_at, updated_at)
           VALUES ('person', 'Synthetic person', 'synthetic person', '2026-08-04', '2026-08-04');",
    )
    .execute(conn)
    .await
    .unwrap();
}

async fn assert_meeting_preserved(conn: &mut SqliteConnection) {
    let values: (
        String,
        String,
        String,
        String,
        String,
        String,
        Option<String>,
        i64,
    ) = sqlx::query_as(
        "SELECT m.title, m.updated_at, t.transcript, t.timestamp, t.speaker, n.notes_markdown,
                t.capture_source, t.speaker_edited
         FROM meetings m JOIN transcripts t ON t.meeting_id = m.id
         JOIN meeting_notes n ON n.meeting_id = m.id
         WHERE m.id = 'meeting' AND t.id = 'line'",
    )
    .fetch_one(&mut *conn)
    .await
    .unwrap();
    assert_eq!(
        values,
        (
            "Synthetic meeting".into(),
            "2026-08-04".into(),
            "Synthetic transcript".into(),
            "2026-08-04".into(),
            "Guest".into(),
            "Synthetic notes".into(),
            None,
            0,
        )
    );
    let display_name: String =
        sqlx::query_scalar("SELECT display_name FROM people WHERE id = 'person'")
            .fetch_one(&mut *conn)
            .await
            .unwrap();
    assert_eq!(display_name, "Synthetic person");
    let integrity: String = sqlx::query_scalar("PRAGMA integrity_check")
        .fetch_one(conn)
        .await
        .unwrap();
    assert_eq!(integrity, "ok");
}

#[test]
fn release_pairs_match_sqlx_and_the_canonical_embedded_bytes() {
    assert_eq!(RELEASED_LINE_ENDING_CHECKSUMS.len(), 11);
    for &(version, lf, crlf) in RELEASED_LINE_ENDING_CHECKSUMS {
        let migration = MIGRATOR
            .iter()
            .find(|migration| migration.version == version)
            .unwrap();
        assert!(!migration.sql.contains('\r'), "{version}");
        assert_eq!(
            DatabaseManager::checksum_hex(&migration.checksum),
            lf,
            "{version}"
        );
        let windows = with_sql(migration, migration.sql.replace('\n', "\r\n"));
        assert_eq!(
            DatabaseManager::checksum_hex(&windows.checksum),
            crlf,
            "{version}"
        );
    }
}

#[tokio::test]
async fn windows_v025_upgrade_reproduces_sqlx_failure_then_preserves_the_library() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("synthetic.sqlite");
    let path = path.to_str().unwrap();
    Sqlite::create_database(path).await.unwrap();
    let mut original = SqliteConnection::connect(path).await.unwrap();
    v025_migrator(|version| version < PEOPLE_MIGRATION_VERSION)
        .run_direct(&mut original)
        .await
        .unwrap();
    seed_meeting(&mut original).await;
    let before = ledger(&mut original).await;
    assert_eq!(before.len(), 20);
    assert!(matches!(
        MIGRATOR.run_direct(&mut original).await,
        Err(MigrateError::VersionMismatch(INITIAL))
    ));
    assert_eq!(ledger(&mut original).await, before);
    original.close().await.unwrap();

    let db = DatabaseManager::new(path, "").await.unwrap();
    let mut conn = db.pool().acquire().await.unwrap();
    let after = ledger(&mut conn).await;
    assert_eq!(after.len(), MIGRATOR.iter().count());
    assert_eq!(after[20].0, V026_FIRST_NEW);
    assert_eq!(after[22].0, V026_LAST);
    let mut expected = before.clone();
    for (row, canonical) in expected.iter_mut().zip(MIGRATOR.iter()) {
        if row.0 < PEOPLE_MIGRATION_VERSION {
            assert_ne!(row.4.as_slice(), canonical.checksum.as_ref());
            row.4 = canonical.checksum.to_vec();
        }
    }
    assert_eq!(after[..before.len()], expected);
    assert_meeting_preserved(&mut conn).await;
    drop(conn);
    db.cleanup().await.unwrap();

    let reopened = DatabaseManager::new(path, "").await.unwrap();
    let mut conn = reopened.pool().acquire().await.unwrap();
    assert_eq!(ledger(&mut conn).await, after);
    assert_meeting_preserved(&mut conn).await;
    drop(conn);
    reopened.cleanup().await.unwrap();
}

#[tokio::test]
async fn lf_release_histories_and_fresh_start_do_not_rewrite_existing_rows() {
    for end_version in [None, Some(V025_LAST), Some(V026_LAST)] {
        let mut conn = SqliteConnection::connect("sqlite::memory:").await.unwrap();
        let before = if let Some(end_version) = end_version {
            let prior = Migrator {
                migrations: Cow::Owned(
                    MIGRATOR
                        .iter()
                        .take_while(|migration| migration.version <= end_version)
                        .cloned()
                        .collect(),
                ),
                ..Migrator::DEFAULT
            };
            prior.run_direct(&mut conn).await.unwrap();
            seed_meeting(&mut conn).await;
            ledger(&mut conn).await
        } else {
            Vec::new()
        };
        DatabaseManager::run_migrations(&mut conn, &MIGRATOR)
            .await
            .unwrap();
        let after = ledger(&mut conn).await;
        assert_eq!(after.len(), MIGRATOR.iter().count());
        assert_eq!(after[..before.len()], before);
        if end_version.is_some() {
            assert_meeting_preserved(&mut conn).await;
        }
        DatabaseManager::run_migrations(&mut conn, &MIGRATOR)
            .await
            .unwrap();
        assert_eq!(ledger(&mut conn).await, after);
    }
}

#[tokio::test]
async fn staged_import_repairs_mixed_released_checksums_without_changing_the_source() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("synthetic.db");
    let target = dir.path().join("synthetic.sqlite");
    let source = source.to_str().unwrap();
    Sqlite::create_database(source).await.unwrap();
    let mut original = SqliteConnection::connect(source).await.unwrap();
    v025_migrator(|version| matches!(version, INITIAL | PEOPLE_MIGRATION_VERSION))
        .run_direct(&mut original)
        .await
        .unwrap();
    seed_meeting(&mut original).await;
    let before = ledger(&mut original).await;
    original.close().await.unwrap();

    let imported = DatabaseManager::new(target.to_str().unwrap(), source)
        .await
        .unwrap();
    let mut conn = imported.pool().acquire().await.unwrap();
    MIGRATOR.run_direct(&mut *conn).await.unwrap();
    assert_meeting_preserved(&mut conn).await;
    drop(conn);
    imported.cleanup().await.unwrap();
    let mut original = SqliteConnection::connect(source).await.unwrap();
    assert_eq!(ledger(&mut original).await, before);
    original.close().await.unwrap();
}

#[tokio::test]
async fn dirty_unknown_and_unreleased_checksums_leave_the_entire_history_intact() {
    for (change, expected) in [
        (
            "UPDATE _sqlx_migrations SET success = 0 WHERE version = 20260822000000",
            MigrateError::Dirty(FIRST_PINNED_AFTER_PEOPLE),
        ),
        (
            "UPDATE _sqlx_migrations SET version = 20261219999999 WHERE version = 20261214000000",
            MigrateError::VersionMissing(UNKNOWN),
        ),
        (
            "UPDATE _sqlx_migrations SET checksum = X'00' WHERE version = 20251229000000",
            MigrateError::VersionMismatch(20251229000000),
        ),
    ] {
        let mut conn = SqliteConnection::connect("sqlite::memory:").await.unwrap();
        v025_migrator(|version| version < PEOPLE_MIGRATION_VERSION)
            .run_direct(&mut conn)
            .await
            .unwrap();
        sqlx::query(change).execute(&mut conn).await.unwrap();
        let before = ledger(&mut conn).await;
        let error = DatabaseManager::run_migrations(&mut conn, &MIGRATOR)
            .await
            .unwrap_err();
        assert_eq!(error.to_string(), sqlx::Error::from(expected).to_string());
        assert_eq!(ledger(&mut conn).await, before);
    }

    let mut conn = SqliteConnection::connect("sqlite::memory:").await.unwrap();
    v025_migrator(|version| matches!(version, INITIAL | FIRST_PINNED_AFTER_PEOPLE))
        .run_direct(&mut conn)
        .await
        .unwrap();
    let before = ledger(&mut conn).await;
    let error = DatabaseManager::run_migrations(&mut conn, &MIGRATOR)
        .await
        .unwrap_err();
    assert!(matches!(
        error,
        sqlx::Error::Migrate(error)
            if matches!(*error, MigrateError::VersionMismatch(FIRST_PINNED_AFTER_PEOPLE))
    ));
    assert_eq!(ledger(&mut conn).await, before);
}

#[tokio::test]
async fn a_known_old_checksum_cannot_bless_a_modified_embedded_migration() {
    let mut conn = SqliteConnection::connect("sqlite::memory:").await.unwrap();
    v025_migrator(|version| version == INITIAL)
        .run_direct(&mut conn)
        .await
        .unwrap();
    let before = ledger(&mut conn).await;
    let mut migrations = MIGRATOR.migrations.to_vec();
    let initial = &mut migrations[0];
    *initial = with_sql(initial, format!("{}\n-- modified SQL bytes", initial.sql));
    let modified = Migrator {
        migrations: Cow::Owned(migrations),
        ..Migrator::DEFAULT
    };
    let error = DatabaseManager::run_migrations(&mut conn, &modified)
        .await
        .unwrap_err();
    assert!(matches!(
        error,
        sqlx::Error::Migrate(error) if matches!(*error, MigrateError::VersionMismatch(INITIAL))
    ));
    assert_eq!(ledger(&mut conn).await, before);
}

#[tokio::test]
async fn failing_pending_sql_rolls_back_prior_pending_sql_and_checksum_repairs() {
    let mut conn = SqliteConnection::connect("sqlite::memory:").await.unwrap();
    v025_migrator(|version| version < PEOPLE_MIGRATION_VERSION)
        .run_direct(&mut conn)
        .await
        .unwrap();
    seed_meeting(&mut conn).await;
    let before = ledger(&mut conn).await;
    let mut migrations = MIGRATOR.migrations.to_vec();
    let failing_migration = migrations
        .iter_mut()
        .find(|migration| migration.version == V026_LAST)
        .unwrap();
    *failing_migration = with_sql(
        failing_migration,
        "UPDATE meetings SET title = 'Should roll back'; \
         INSERT INTO nonexistent_table VALUES (1);"
            .into(),
    );
    let failing = Migrator {
        migrations: Cow::Owned(migrations),
        ..Migrator::DEFAULT
    };
    let error = DatabaseManager::run_migrations(&mut conn, &failing)
        .await
        .unwrap_err();
    assert!(matches!(
        error,
        sqlx::Error::Migrate(error) if matches!(*error, MigrateError::ExecuteMigration(_, V026_LAST))
    ));
    assert_eq!(ledger(&mut conn).await, before);
    let capture_source: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pragma_table_info('transcripts') WHERE name = 'capture_source'",
    )
    .fetch_one(&mut conn)
    .await
    .unwrap();
    assert_eq!(capture_source, 0);
    DatabaseManager::run_migrations(&mut conn, &MIGRATOR)
        .await
        .unwrap();
    assert_meeting_preserved(&mut conn).await;
}
