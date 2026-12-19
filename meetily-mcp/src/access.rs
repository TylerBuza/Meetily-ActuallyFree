//! Desktop-owned consent, and the stdio child's read-only verifier.
//! The permission record contains no bearer, titles, transcript or speaker names.
use crate::{profile, reader, FLAG, TOKEN};
use hmac::{Hmac, Mac};
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

const MAX_GRANT_BYTES: u64 = 32 * 1024;
const MAX_MEETINGS: usize = 20;
const DURATIONS: [u64; 3] = [15, 60, 240];

// Never pass a driver, OS, parser or client-supplied error to either UI.
#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    Denied,
    Invalid,
    Profile,
    Database,
    Changed,
    Existing,
}
pub type Result<T> = std::result::Result<T, Error>;

impl From<std::io::Error> for Error {
    fn from(_: std::io::Error) -> Self {
        Self::Profile
    }
}
impl From<sqlx::Error> for Error {
    fn from(_: sqlx::Error) -> Self {
        Self::Database
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Approval {
    pub acknowledged: bool,
    pub minutes: u64,
    pub meetings: Vec<Selection>,
    pub review_revision: String,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Selection {
    pub id: String,
    pub revision: String,
    pub transcript: bool,
    pub speakers: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Meeting {
    pub id: String,
    pub title: String,
    pub created_at: String,
    pub revision: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    pub meetings: Vec<Meeting>,
    pub next_offset: Option<u32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Shared {
    pub title: Option<String>,
    pub created_at: Option<String>,
    pub transcript: bool,
    pub speakers: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub expires_at: u64,
    pub expired: bool,
    pub meetings: Vec<Shared>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsStatus {
    pub app_image: bool,
    pub status: Option<Status>,
}

// Deliberately no Debug or Deserialize. This reply is the only way to obtain
// the configuration; the status command never returns it.
#[derive(Serialize)]
pub struct Setup {
    pub status: Status,
    pub config: String,
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Allowed {
    pub selection: Selection,
    pub reference: String,
    pub recording: Option<String>,
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Grant {
    pub profile: String,
    pub issued_at: u64,
    pub expires_at: u64,
    pub meetings: Vec<Allowed>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    grant: Grant,
    tag: [u8; 32],
}

fn now() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Error::Denied)?
        .as_secs())
}

fn random_hex<const N: usize>() -> Result<String> {
    let mut bytes = [0u8; N];
    OsRng
        .try_fill_bytes(&mut bytes)
        .map_err(|_| Error::Profile)?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn valid_hex(value: &str, length: usize) -> bool {
    value.len() == length && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn valid_selection(selection: &Selection) -> bool {
    !selection.id.is_empty()
        && !selection.id.contains('\0')
        && selection.id.len() <= 128
        && valid_hex(&selection.revision, 64)
        && (!selection.speakers || selection.transcript)
}

impl Grant {
    fn valid(&self) -> bool {
        valid_hex(&self.profile, 64)
            && DURATIONS
                .iter()
                .any(|m| self.expires_at.checked_sub(self.issued_at) == Some(m * 60))
            && (1..=MAX_MEETINGS).contains(&self.meetings.len())
            && self.meetings.iter().enumerate().all(|(i, item)| {
                valid_selection(&item.selection)
                    && valid_hex(&item.reference, 32)
                    && item.selection.transcript == item.recording.is_some()
                    && item
                        .recording
                        .as_ref()
                        .map_or(true, |stamp| valid_hex(stamp, 64))
                    && self.meetings[..i].iter().all(|other| {
                        other.selection.id != item.selection.id && other.reference != item.reference
                    })
            })
    }

    fn status(&self, current: &[Meeting], time: u64) -> Status {
        let meetings = self
            .meetings
            .iter()
            .map(|item| {
                let row = current
                    .iter()
                    .find(|m| m.id == item.selection.id && m.revision == item.selection.revision);
                Shared {
                    title: row.map(|m| m.title.clone()),
                    created_at: row.map(|m| m.created_at.clone()),
                    transcript: item.selection.transcript,
                    speakers: item.selection.speakers,
                }
            })
            .collect();
        Status {
            expires_at: self.expires_at,
            expired: time < self.issued_at || time >= self.expires_at,
            meetings,
        }
    }

    // The random bearer authenticates the complete, canonically serialized
    // scope. Changing even one label permission invalidates the credential.
    fn authenticator(&self, token: &str) -> Result<Hmac<Sha256>> {
        let mut mac =
            Hmac::<Sha256>::new_from_slice(token.as_bytes()).map_err(|_| Error::Denied)?;
        mac.update(b"meetily-mcp-access-v1\0");
        mac.update(&serde_json::to_vec(self).map_err(|_| Error::Denied)?);
        Ok(mac)
    }
}

fn read_record(root: &Path) -> Result<Option<Record>> {
    profile::checked_root(root)?;
    let path = root.join(profile::GRANT_FILE);
    if !profile::regular_file(&path)? {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    File::open(path)?
        .take(MAX_GRANT_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_GRANT_BYTES {
        return Err(Error::Profile);
    }
    let record: Record = serde_json::from_slice(&bytes).map_err(|_| Error::Profile)?;
    if !record.grant.valid() {
        return Err(Error::Profile);
    }
    Ok(Some(record))
}

/// Only called by the desktop with the already-initialized AppState pool.
pub async fn choices(pool: &SqlitePool, root: &Path, query: &str, offset: u32) -> Result<Page> {
    if profile::is_app_image() {
        return Err(Error::Profile);
    }
    if query.chars().count() > 128 || query.contains('\0') || offset > reader::MAX_OFFSET {
        return Err(Error::Invalid);
    }
    let identity = profile::identity(root)?;
    let mut conn = pool.acquire().await?;
    reader::choices(&mut conn, &identity, query.trim(), offset).await
}

pub async fn status(pool: &SqlitePool, root: &Path) -> Result<SettingsStatus> {
    // A transient launcher rules out new setup, never inspection or revocation.
    let status = if let Some(Record { grant, .. }) = read_record(root)? {
        if profile::identity(root)? != grant.profile {
            return Err(Error::Changed);
        }
        let mut tx = pool.begin().await?;
        let current = reader::current(&mut tx, &grant).await?;
        tx.commit().await?;
        Some(grant.status(&current, now()?))
    } else {
        None
    };
    Ok(SettingsStatus {
        app_image: profile::is_app_image(),
        status,
    })
}

struct Snapshot {
    profile: String,
    current: Vec<Meeting>,
    stamps: HashMap<String, String>,
    revision: String,
}

async fn snapshot(pool: &SqlitePool, root: &Path, meetings: &[Selection]) -> Result<Snapshot> {
    if !(1..=MAX_MEETINGS).contains(&meetings.len())
        || meetings.iter().enumerate().any(|(i, selection)| {
            !valid_selection(selection)
                || meetings[..i].iter().any(|other| other.id == selection.id)
        })
    {
        return Err(Error::Invalid);
    }
    let identity = profile::identity(root)?;
    let mut tx = pool.begin().await?;
    let main: String =
        sqlx::query_scalar("SELECT file FROM pragma_database_list WHERE name = 'main'")
            .fetch_one(&mut *tx)
            .await?;
    if fs::canonicalize(main)? != fs::canonicalize(profile::database(root))? {
        return Err(Error::Profile);
    }
    let (current, stamps) = reader::review(&mut tx, &identity, meetings).await?;
    tx.commit().await?;
    // Bind each picker revision and its exact fields to the ordered turn
    // identities read in this snapshot. Never hash the unordered map itself.
    let scope: Vec<_> = meetings.iter().map(|s| (s, stamps.get(&s.id))).collect();
    let bytes = serde_json::to_vec(&scope).map_err(|_| Error::Invalid)?;
    Ok(Snapshot {
        profile: identity,
        current,
        stamps,
        revision: format!("{:x}", Sha256::digest(bytes)),
    })
}

/// Only an opaque revision crosses IPC. No transaction stays open while the
/// user reviews sharing, and review itself never creates a permission.
pub async fn review(pool: &SqlitePool, root: &Path, meetings: &[Selection]) -> Result<String> {
    if profile::is_app_image() {
        return Err(Error::Profile);
    }
    Ok(snapshot(pool, root, meetings).await?.revision)
}

pub async fn approve(
    pool: &SqlitePool,
    command: &Path,
    root: &Path,
    approval: Approval,
) -> Result<Setup> {
    if !approval.acknowledged
        || !DURATIONS.contains(&approval.minutes)
        || !valid_hex(&approval.review_revision, 64)
    {
        return Err(Error::Invalid);
    }
    let kind = profile::approved_location(command, root)?;
    profile::checked_root(root)?;
    let path = root.join(profile::GRANT_FILE);
    if profile::regular_file(&path)? {
        return Err(Error::Existing);
    }
    let reviewed = snapshot(pool, root, &approval.meetings).await?;
    if reviewed.revision != approval.review_revision {
        return Err(Error::Changed);
    }
    let token = format!("mcp1{kind}.{}", random_hex::<32>()?);
    let mut meetings = Vec::new();
    for selection in approval.meetings {
        meetings.push(Allowed {
            reference: random_hex::<16>()?,
            recording: reviewed.stamps.get(&selection.id).cloned(),
            selection,
        });
    }
    let issued_at = now()?;
    let grant = Grant {
        profile: reviewed.profile,
        issued_at,
        expires_at: issued_at + 60 * approval.minutes,
        meetings,
    };
    if !grant.valid() || profile::identity(root)? != grant.profile {
        return Err(Error::Changed);
    }
    let tag = grant.authenticator(&token)?.finalize().into_bytes().into();
    let setup = Setup {
        status: grant.status(&reviewed.current, issued_at),
        config: serde_json::to_string_pretty(&serde_json::json!({
            "mcpServers": { "meetily": { "command": command, "args": [FLAG], "env": { (TOKEN): token } } }
        })).map_err(|_| Error::Profile)?,
    };
    let bytes = serde_json::to_vec(&Record { grant, tag }).map_err(|_| Error::Profile)?;
    if bytes.len() as u64 > MAX_GRANT_BYTES {
        return Err(Error::Invalid);
    }
    // Publish an entire record at once. Temporary files are private on Unix.
    // Never replace an active grant, even if a second approval races this one.
    let mut temp = tempfile::NamedTempFile::new_in(root)?;
    temp.write_all(&bytes)?;
    temp.as_file().sync_all()?;
    temp.persist_noclobber(path).map_err(|_| Error::Profile)?;
    Ok(setup)
}

/// Works even if the database is unavailable or the record is corrupt.
pub fn revoke(root: &Path) -> Result<()> {
    profile::checked_root(root)?;
    match fs::remove_file(root.join(profile::GRANT_FILE)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(Error::Profile),
    }
}

/// This process keeps only its credential, never an authorization decision.
pub(crate) struct Credential {
    pub root: PathBuf,
    token: String,
    started: Instant,
    wall: u64,
}

impl Credential {
    pub fn from_env() -> Option<Self> {
        let token = std::env::var(TOKEN).ok()?;
        let (kind, nonce) = token.strip_prefix("mcp1")?.split_once('.')?;
        if !valid_hex(nonce, 64) {
            return None;
        }
        let root = profile::locate(&std::env::current_exe().ok()?, kind).ok()?;
        Some(Self {
            root,
            token,
            started: Instant::now(),
            wall: now().ok()?,
        })
    }

    pub fn authorize(&self) -> Result<Grant> {
        let Record { grant, tag } = read_record(&self.root)?.ok_or(Error::Denied)?;
        grant
            .authenticator(&self.token)?
            .verify_slice(&tag)
            .map_err(|_| Error::Denied)?;
        let time = now()?;
        if time < grant.issued_at
            || time >= grant.expires_at
            || self.wall.saturating_add(self.started.elapsed().as_secs()) >= grant.expires_at
            || grant.profile != profile::identity(&self.root)?
        {
            return Err(Error::Denied);
        }
        Ok(grant)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn granted(root: &Path, age: u64) -> (Credential, Grant) {
        File::create(profile::database(root)).unwrap();
        let issued_at = now().unwrap() - age;
        let token = random_hex::<32>().unwrap();
        let grant = Grant {
            profile: profile::identity(root).unwrap(),
            issued_at,
            expires_at: issued_at + 900,
            meetings: vec![Allowed {
                selection: Selection {
                    id: "fixture".into(),
                    revision: "a".repeat(64),
                    transcript: false,
                    speakers: false,
                },
                reference: "b".repeat(32),
                recording: None,
            }],
        };
        let tag = grant
            .authenticator(&token)
            .unwrap()
            .finalize()
            .into_bytes()
            .into();
        let record = Record { grant, tag };
        fs::write(
            root.join(profile::GRANT_FILE),
            serde_json::to_vec(&record).unwrap(),
        )
        .unwrap();
        let credential = Credential {
            root: root.to_owned(),
            token,
            wall: now().unwrap(),
            started: Instant::now(),
        };
        (credential, record.grant)
    }

    #[test]
    fn expired_and_tampered_records_are_denied() {
        let dir = tempfile::tempdir().unwrap();
        let (expired, _) = granted(dir.path(), 900);
        assert!(expired.authorize().is_err());
        let (credential, _) = granted(dir.path(), 0);
        let path = dir.path().join(profile::GRANT_FILE);
        let mut record = read_record(dir.path()).unwrap().unwrap();
        record.grant.meetings[0].selection.transcript = true;
        record.grant.meetings[0].recording = Some("c".repeat(64));
        assert!(record.grant.valid());
        fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
        assert!(credential.authorize().is_err());
        fs::write(&path, vec![b' '; MAX_GRANT_BYTES as usize + 1]).unwrap();
        assert!(credential.authorize().is_err());
        fs::write(&path, b"{").unwrap();
        assert!(credential.authorize().is_err());
        revoke(dir.path()).unwrap();
        revoke(dir.path()).unwrap();
        assert!(!path.exists());
    }

    #[test]
    fn monotonic_expiry_bounds_an_open_process_after_a_wall_clock_change() {
        let dir = tempfile::tempdir().unwrap();
        let (mut credential, grant) = granted(dir.path(), 0);
        assert!(credential.authorize().is_ok());
        credential.wall = grant.expires_at;
        assert!(credential.authorize().is_err());
    }

    #[tokio::test]
    async fn appimage_marker_blocks_only_linux_setup_and_never_revoke() {
        // Isolate APPIMAGE from other tests that exercise installed setup.
        if std::env::var_os("APPIMAGE").is_none() {
            let result = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", std::thread::current().name().unwrap()])
                .env("APPIMAGE", "/synthetic/Meetily.AppImage")
                .status()
                .unwrap();
            assert!(result.success());
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let (_, grant) = granted(root, 0);
        let pool = SqlitePool::connect_with(
            sqlx::sqlite::SqliteConnectOptions::new().filename(profile::database(root)),
        )
        .await
        .unwrap();
        sqlx::migrate!("../frontend/src-tauri/migrations")
            .run(&pool)
            .await
            .unwrap();
        let active = status(&pool, root).await.unwrap();
        assert!(active.status.is_some());
        assert_eq!(active.app_image, cfg!(target_os = "linux"));
        if active.app_image {
            assert!(matches!(
                choices(&pool, root, "", 0).await,
                Err(Error::Profile)
            ));
            let selection = &grant.meetings[0].selection;
            assert_eq!(
                review(&pool, root, std::slice::from_ref(selection)).await,
                Err(Error::Profile)
            );
        } else {
            assert!(choices(&pool, root, "", 0).await.is_ok());
        }
        revoke(root).unwrap();
        let cleared = status(&pool, root).await.unwrap();
        assert_eq!(cleared.app_image, active.app_image);
        assert!(cleared.status.is_none());
        pool.close().await;
    }

    #[cfg(unix)]
    #[test]
    fn redirected_profile_cannot_remove_another_profiles_grant() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("data");
        let (credential, _) = granted(dir.path(), 0);
        std::os::unix::fs::symlink(dir.path(), &root).unwrap();
        assert!(revoke(&root).is_err());
        assert!(credential.authorize().is_ok());
    }

    #[test]
    fn profile_copy_and_database_replacement_need_new_consent() {
        let old = tempfile::tempdir().unwrap();
        let new = tempfile::tempdir().unwrap();
        let (mut credential, _) = granted(old.path(), 0);
        assert!(credential.authorize().is_ok());
        fs::copy(
            old.path().join(profile::GRANT_FILE),
            new.path().join(profile::GRANT_FILE),
        )
        .unwrap();
        fs::copy(profile::database(old.path()), profile::database(new.path())).unwrap();
        credential.root = new.path().to_owned();
        assert!(credential.authorize().is_err());
        credential.root = old.path().to_owned();
        fs::rename(profile::database(old.path()), old.path().join("old.sqlite")).unwrap();
        File::create(profile::database(old.path())).unwrap();
        assert!(credential.authorize().is_err());
    }
}
