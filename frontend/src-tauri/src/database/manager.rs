use sqlx::{
    migrate::{Migrate, MigrateDatabase, MigrateError, Migrator},
    Connection, Result, Sqlite, SqliteConnection, SqlitePool, Transaction,
};
use std::fmt::Write;
use std::fs;
use std::path::Path;
use std::sync::Arc;
use tokio::sync::Notify;

mod migration_checksums;
use migration_checksums::RELEASED_LINE_ENDING_CHECKSUMS;

static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

const PEOPLE_MIGRATION_VERSION: i64 = 20260811000000;
// 20260928000000_unified_workspace adds these to `people` with ALTER TABLE.
// SQLite appends them to the stored definition, in this order.
const PEOPLE_WORKSPACE_COLUMNS: &str = ", email TEXT, company TEXT, role TEXT, phone TEXT, \
     is_manual INTEGER NOT NULL DEFAULT 0 CHECK (is_manual IN (0, 1))";

#[derive(Clone)]
pub struct DatabaseManager {
    pool: SqlitePool,
    exports_changed: Arc<Notify>,
}

impl DatabaseManager {
    pub async fn new(tauri_db_path: &str, backend_db_path: &str) -> Result<Self> {
        let target = Path::new(tauri_db_path);
        let parent = target.parent().unwrap_or(Path::new("."));
        if !parent.exists() {
            fs::create_dir_all(parent).map_err(sqlx::Error::Io)?;
        }

        // A failed or interrupted import must not be mistaken for an existing
        // installation on restart. Publish the copy only after clearing its
        // export grants, pending work and file ownership.
        let import = if target.exists() {
            None
        } else if Path::new(backend_db_path).exists() {
            log::info!(
                "Copying database from {} to {}",
                backend_db_path,
                tauri_db_path
            );
            let staged = tempfile::NamedTempFile::new_in(parent)
                .map_err(sqlx::Error::Io)?
                .into_temp_path();
            fs::copy(backend_db_path, &staged).map_err(sqlx::Error::Io)?;
            Some(staged)
        } else {
            log::info!("Creating database at {}", tauri_db_path);
            Sqlite::create_database(tauri_db_path).await?;
            None
        };
        // Own the migration connection through close. Returning a checkout to
        // a pool is asynchronous and can leave the staged database open when
        // Windows tries to rename it. No app connections exist at this point.
        let mut migration = match &import {
            Some(staged) => {
                let options = sqlx::sqlite::SqliteConnectOptions::new().filename(staged);
                SqliteConnection::connect_with(&options).await?
            }
            None => SqliteConnection::connect(tauri_db_path).await?,
        };
        let migrated = async {
            Self::run_migrations(&mut migration, &MIGRATOR).await?;
            if import.is_some() {
                crate::auto_export::reset_imported_library(&mut migration).await?;
                // Only the main file is published. Check the reset made it
                // there without changing the library's journal mode.
                let (busy, pages, written): (i64, i64, i64) =
                    sqlx::query_as("PRAGMA wal_checkpoint(TRUNCATE)")
                        .fetch_one(&mut migration)
                        .await?;
                if busy != 0 || pages != written {
                    return Err(sqlx::Error::Protocol(
                        "Could not checkpoint the imported library".into(),
                    ));
                }
            }
            Ok::<_, sqlx::Error>(())
        }
        .await;
        migration.close().await?;
        migrated?;
        if let Some(staged) = import {
            staged
                .persist_noclobber(target)
                .map_err(|e| sqlx::Error::Io(e.error))?;
        }
        let exports_changed = Arc::new(Notify::new());
        let signal = exports_changed.clone();
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .after_connect(move |conn, _| {
                Box::pin(crate::auto_export::install_hooks(conn, signal.clone()))
            })
            .connect(tauri_db_path)
            .await?;

        Ok(DatabaseManager {
            pool,
            exports_changed,
        })
    }

    async fn run_migrations(connection: &mut SqliteConnection, migrator: &Migrator) -> Result<()> {
        // SQLx's SQLite migration lock is a no-op. Acquire the writer before
        // reading history; SQLx applies pending migrations with nested savepoints.
        // Keep both history repairs and pending SQL in this rollback boundary.
        let mut transaction = connection.begin_with("BEGIN IMMEDIATE").await?;
        let result = async {
            let repaired = Self::reconcile_migration_checksums(&mut transaction, migrator).await?;
            migrator.run_direct(&mut *transaction).await?;
            Ok::<_, sqlx::Error>(repaired)
        }
        .await;
        let repaired = match result {
            Ok(repaired) => repaired,
            Err(error) => {
                transaction.rollback().await?;
                return Err(error);
            }
        };
        transaction.commit().await?;
        if !repaired.is_empty() {
            log::warn!("Repaired known Windows CRLF migration checksums: {repaired:?}");
        }
        Ok(())
    }

    async fn reconcile_migration_checksums(
        connection: &mut SqliteConnection,
        migrator: &Migrator,
    ) -> Result<Vec<i64>> {
        connection.ensure_migrations_table().await?;
        let applied = sqlx::query_as::<_, (i64, bool, Vec<u8>)>(
            "SELECT version, success = 1, checksum FROM _sqlx_migrations ORDER BY version",
        )
        .fetch_all(&mut *connection)
        .await?;
        if let Some((version, _, _)) = applied.iter().find(|(_, success, _)| !*success) {
            return Err(MigrateError::Dirty(*version).into());
        }

        let mut repaired = Vec::new();
        for (version, _, checksum) in applied {
            let migration = migrator
                .iter()
                .find(|migration| {
                    migration.version == version && !migration.migration_type.is_down_migration()
                })
                .ok_or(MigrateError::VersionMissing(version))?;
            if migration.checksum.as_ref() == checksum.as_slice() {
                continue;
            }
            let stored = Self::checksum_hex(&checksum);
            let embedded = Self::checksum_hex(&migration.checksum);
            // Never bless modified SQL by deriving the alias from whatever is
            // embedded in this build. Both endpoints must match shipped bytes.
            if !RELEASED_LINE_ENDING_CHECKSUMS
                .iter()
                .any(|&(known, lf, crlf)| known == version && crlf == stored && lf == embedded)
            {
                return Err(MigrateError::VersionMismatch(version).into());
            }
            if version == PEOPLE_MIGRATION_VERSION {
                Self::validate_people_schema(connection).await?;
            }
            let result = sqlx::query(
                "UPDATE _sqlx_migrations SET checksum = ? WHERE version = ? AND success = 1 AND checksum = ?",
            )
            .bind(migration.checksum.as_ref())
            .bind(version)
            .bind(checksum)
            .execute(&mut *connection)
            .await?;
            if result.rows_affected() != 1 {
                return Err(MigrateError::VersionMismatch(version).into());
            }
            repaired.push(version);
        }
        Ok(repaired)
    }

    fn checksum_hex(bytes: &[u8]) -> String {
        let mut checksum = String::with_capacity(bytes.len() * 2);
        for byte in bytes {
            write!(checksum, "{byte:02X}").expect("writing to a String cannot fail");
        }
        checksum
    }

    async fn validate_people_schema(connection: &mut SqliteConnection) -> Result<()> {
        let schema_objects = sqlx::query_as::<_, (String, String, String)>(
            r#"
            SELECT type, name, sql
            FROM sqlite_master
            WHERE (type = 'table' AND name IN ('people', 'person_speakers'))
               OR (type = 'index' AND name IN (
                   'idx_person_speakers_person_id',
                   'idx_person_speakers_meeting_id',
                   'idx_people_display_name'
               ))
            ORDER BY type, name
            "#,
        )
        .fetch_all(connection)
        .await?;
        let expected_schema = [
            (
                "index",
                "idx_people_display_name",
                "CREATE INDEX idx_people_display_name ON people(display_name)",
            ),
            (
                "index",
                "idx_person_speakers_meeting_id",
                "CREATE INDEX idx_person_speakers_meeting_id ON person_speakers(meeting_id)",
            ),
            (
                "index",
                "idx_person_speakers_person_id",
                "CREATE INDEX idx_person_speakers_person_id ON person_speakers(person_id)",
            ),
            (
                "table",
                "people",
                r#"CREATE TABLE people (
                    id TEXT PRIMARY KEY,
                    display_name TEXT NOT NULL CHECK (length(trim(display_name)) > 0),
                    normalized_name TEXT NOT NULL UNIQUE CHECK (length(normalized_name) > 0),
                    notes TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )"#,
            ),
            (
                "table",
                "person_speakers",
                r#"CREATE TABLE person_speakers (
                    person_id TEXT NOT NULL,
                    meeting_id TEXT NOT NULL,
                    speaker_label TEXT NOT NULL,
                    PRIMARY KEY (person_id, meeting_id, speaker_label),
                    UNIQUE (meeting_id, speaker_label),
                    FOREIGN KEY (person_id) REFERENCES people(id) ON DELETE CASCADE,
                    FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE
                )"#,
            ),
        ];
        let schema_matches = schema_objects.len() == expected_schema.len()
            && schema_objects.iter().zip(expected_schema).all(
                |((object_type, name, sql), (expected_type, expected_name, expected_sql))| {
                    object_type == expected_type
                        && name == expected_name
                        && Self::schema_sql_matches(name, sql, expected_sql)
                },
            );
        if !schema_matches {
            return Err(sqlx::Error::Protocol(
                "Refusing to repair the people migration checksum because its schema differs"
                    .to_string(),
            ));
        }

        Ok(())
    }

    /// A database repaired after the workspace migration has the original
    /// `people` table plus exactly the workspace columns. Anything else differs.
    fn schema_sql_matches(name: &str, sql: &str, expected_sql: &str) -> bool {
        let actual = Self::normalize_schema_sql(sql);
        let expected = Self::normalize_schema_sql(expected_sql);
        if actual == expected {
            return true;
        }
        name == "people"
            && expected.strip_suffix(')').is_some_and(|columns| {
                actual
                    == format!(
                        "{columns}{})",
                        Self::normalize_schema_sql(PEOPLE_WORKSPACE_COLUMNS)
                    )
            })
    }

    fn normalize_schema_sql(sql: &str) -> String {
        sql.chars()
            .filter(|character| !character.is_whitespace())
            .flat_map(char::to_lowercase)
            .collect()
    }

    // NOTE: So for the first time users they needs to start the application
    // after they can just delete the existing .sqlite file and then copy the existing .db file to
    // the current app dir, So the system detects legacy db and copy it and starts with that data
    // (Newly created .sqlite with the copied content from .db)
    pub async fn new_from_app_handle(app_handle: &tauri::AppHandle) -> Result<Self> {
        // Resolve the install-local data directory (portable / self-contained).
        let app_data_dir = crate::paths::install_data_root();
        if !app_data_dir.exists() {
            fs::create_dir_all(&app_data_dir).map_err(|e| sqlx::Error::Io(e))?;
        }

        // Define database paths
        let tauri_db_path = app_data_dir
            .join("meeting_minutes.sqlite")
            .to_string_lossy()
            .to_string();
        // Legacy backend DB path (for auto-migration if exists)
        let backend_db_path = app_data_dir
            .join("meeting_minutes.db")
            .to_string_lossy()
            .to_string();

        // WAL file paths for defensive cleanup
        let wal_path = app_data_dir.join("meeting_minutes.sqlite-wal");
        let shm_path = app_data_dir.join("meeting_minutes.sqlite-shm");

        log::info!("Tauri DB path: {}", tauri_db_path);
        log::info!("Legacy backend DB path: {}", backend_db_path);

        // Try to open database with defensive WAL handling
        let database = match Self::new(&tauri_db_path, &backend_db_path).await {
            Ok(db_manager) => {
                log::info!("Database opened successfully");
                Ok(db_manager)
            }
            Err(e) => {
                // Check if error is due to corrupted WAL file
                let error_msg = e.to_string();
                if error_msg.contains("malformed") || error_msg.contains("corrupt") {
                    log::warn!("Database appears corrupted, likely due to orphaned WAL file. Attempting recovery...");
                    log::warn!("Error details: {}", error_msg);

                    // Delete potentially corrupted WAL/SHM files
                    if wal_path.exists() {
                        match fs::remove_file(&wal_path) {
                            Ok(_) => log::info!("Removed orphaned WAL file: {:?}", wal_path),
                            Err(e) => log::warn!("Failed to remove WAL file: {}", e),
                        }
                    }
                    if shm_path.exists() {
                        match fs::remove_file(&shm_path) {
                            Ok(_) => log::info!("Removed orphaned SHM file: {:?}", shm_path),
                            Err(e) => log::warn!("Failed to remove SHM file: {}", e),
                        }
                    }

                    // Retry connection without WAL files
                    log::info!("Retrying database connection after WAL cleanup...");
                    match Self::new(&tauri_db_path, &backend_db_path).await {
                        Ok(db_manager) => {
                            log::info!("Database opened successfully after WAL recovery");
                            Ok(db_manager)
                        }
                        Err(retry_err) => {
                            log::error!(
                                "Database connection failed even after WAL cleanup: {}",
                                retry_err
                            );
                            Err(retry_err)
                        }
                    }
                } else {
                    // Not a WAL-related error, propagate original error
                    log::error!("Database connection failed: {}", error_msg);
                    Err(e)
                }
            }
        }?;
        crate::auto_export::commands::watch(
            app_handle.clone(),
            database.pool(),
            database.exports_changed.clone(),
        );
        Ok(database)
    }

    /// Check if this is the first launch (sqlite database doesn't exist yet)
    pub async fn is_first_launch(app_handle: &tauri::AppHandle) -> Result<bool> {
        let _ = app_handle; // retained for signature compatibility
        let app_data_dir = crate::paths::install_data_root();

        let tauri_db_path = app_data_dir.join("meeting_minutes.sqlite");

        Ok(!tauri_db_path.exists())
    }

    /// Import a legacy database from the specified path and initialize
    pub async fn import_legacy_database(
        app_handle: &tauri::AppHandle,
        legacy_db_path: &str,
    ) -> Result<Self> {
        let _ = app_handle; // retained for signature compatibility
        let app_data_dir = crate::paths::install_data_root();

        if !app_data_dir.exists() {
            fs::create_dir_all(&app_data_dir).map_err(|e| sqlx::Error::Io(e))?;
        }

        // Copy legacy database to app data directory as meeting_minutes.db
        let target_legacy_path = app_data_dir.join("meeting_minutes.db");
        log::info!(
            "Copying legacy database from {} to {}",
            legacy_db_path,
            target_legacy_path.display()
        );

        fs::copy(legacy_db_path, &target_legacy_path).map_err(|e| sqlx::Error::Io(e))?;

        // Now use the standard initialization which will detect and migrate the legacy db
        Self::new_from_app_handle(app_handle).await
    }

    pub fn pool(&self) -> &SqlitePool {
        &self.pool
    }

    pub async fn with_transaction<T, F, Fut>(&self, f: F) -> Result<T>
    where
        F: FnOnce(&mut Transaction<'_, Sqlite>) -> Fut,
        Fut: std::future::Future<Output = Result<T>>,
    {
        let mut tx = self.pool.begin().await?;
        let result = f(&mut tx).await;

        match result {
            Ok(val) => {
                tx.commit().await?;
                Ok(val)
            }
            Err(err) => {
                tx.rollback().await?;
                Err(err)
            }
        }
    }

    /// Cleanup database connection and checkpoint WAL
    /// This should be called on application shutdown to ensure:
    /// - All WAL changes are written to the main database file
    /// - The .wal and .shm files are deleted
    /// - Connection pool is gracefully closed
    pub async fn cleanup(&self) -> Result<()> {
        log::info!("Starting database cleanup...");

        // Force checkpoint of WAL to main database file and remove WAL file
        // TRUNCATE mode: checkpoints all pages AND deletes the WAL file
        match sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
            .execute(&self.pool)
            .await
        {
            Ok(_) => log::info!("WAL checkpoint completed successfully"),
            Err(e) => log::warn!("WAL checkpoint failed (non-fatal): {}", e),
        }

        // Close the connection pool gracefully
        self.pool.close().await;
        log::info!("Database connection pool closed");

        Ok(())
    }
}

#[cfg(test)]
mod migration_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn repairs_known_people_migration_line_ending_checksum() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        MIGRATOR.run(&pool).await.unwrap();
        sqlx::query(
            "UPDATE _sqlx_migrations SET checksum = X'75A90F5D84A2D6E6FE0AF8ABC583FEE66A10816AA39916AE2CB73AA728BD5F9FAB199C62CFEDD1F5D1083D795BD09B57' WHERE version = ?",
        )
        .bind(PEOPLE_MIGRATION_VERSION)
        .execute(&pool)
        .await
        .unwrap();

        DatabaseManager::run_migrations(&mut pool.acquire().await.unwrap(), &MIGRATOR)
            .await
            .unwrap();

        let stored_checksum: String = sqlx::query_scalar(
            "SELECT upper(hex(checksum)) FROM _sqlx_migrations WHERE version = ?",
        )
        .bind(PEOPLE_MIGRATION_VERSION)
        .fetch_one(&pool)
        .await
        .unwrap();
        let expected_checksum = MIGRATOR
            .iter()
            .find(|migration| migration.version == PEOPLE_MIGRATION_VERSION)
            .unwrap()
            .checksum
            .iter()
            .map(|byte| format!("{byte:02X}"))
            .collect::<String>();
        assert_eq!(stored_checksum, expected_checksum);
    }

    #[tokio::test]
    async fn rejects_unknown_people_migration_checksum() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        MIGRATOR.run(&pool).await.unwrap();
        sqlx::query("UPDATE _sqlx_migrations SET checksum = X'00' WHERE version = ?")
            .bind(PEOPLE_MIGRATION_VERSION)
            .execute(&pool)
            .await
            .unwrap();

        let error = DatabaseManager::run_migrations(&mut pool.acquire().await.unwrap(), &MIGRATOR)
            .await
            .unwrap_err();
        assert!(error
            .to_string()
            .contains("previously applied but has been modified"));
    }

    #[tokio::test]
    async fn rejects_known_checksum_when_people_schema_differs() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        MIGRATOR.run(&pool).await.unwrap();
        sqlx::query("DROP INDEX idx_people_display_name")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("CREATE INDEX idx_people_display_name ON people(normalized_name)")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE _sqlx_migrations SET checksum = X'75A90F5D84A2D6E6FE0AF8ABC583FEE66A10816AA39916AE2CB73AA728BD5F9FAB199C62CFEDD1F5D1083D795BD09B57' WHERE version = ?",
        )
        .bind(PEOPLE_MIGRATION_VERSION)
        .execute(&pool)
        .await
        .unwrap();

        let error = DatabaseManager::run_migrations(&mut pool.acquire().await.unwrap(), &MIGRATOR)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("schema differs"));
    }

    #[tokio::test]
    async fn rejects_known_checksum_when_people_has_unexpected_columns() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        MIGRATOR.run(&pool).await.unwrap();
        sqlx::query("ALTER TABLE people ADD COLUMN nickname TEXT")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE _sqlx_migrations SET checksum = X'75A90F5D84A2D6E6FE0AF8ABC583FEE66A10816AA39916AE2CB73AA728BD5F9FAB199C62CFEDD1F5D1083D795BD09B57' WHERE version = ?",
        )
        .bind(PEOPLE_MIGRATION_VERSION)
        .execute(&pool)
        .await
        .unwrap();

        let error = DatabaseManager::run_migrations(&mut pool.acquire().await.unwrap(), &MIGRATOR)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("schema differs"));
    }
}
