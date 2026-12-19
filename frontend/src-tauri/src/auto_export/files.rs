//! All paths and filenames are native-owned. No IPC command accepts a directory,
//! basename, extension or overwrite flag from the renderer.
#[cfg(test)]
use super::tests::{pause_at, Pause, Stage};
use super::{Error, Format, Result};
use chrono::{DateTime, Local, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, Metadata, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;
use uuid::Uuid;
#[cfg(windows)]
use {
    std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
    windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE,
        FILE_SHARE_READ, FILE_SHARE_WRITE,
    },
};

pub(super) const MAX_BYTES: usize = 32 * 1024 * 1024;

#[derive(Clone, Serialize, Deserialize, Eq, PartialEq)]
pub(super) struct Directory {
    path: PathBuf,
    identity: [u64; 2],
}

#[cfg(unix)]
fn identity(file: &File) -> io::Result<[u64; 2]> {
    use std::os::unix::fs::MetadataExt;
    let metadata = file.metadata()?;
    Ok([metadata.dev(), metadata.ino()])
}

#[cfg(windows)]
fn identity(file: &File) -> io::Result<[u64; 2]> {
    // Windows may reuse creation times when a path is replaced. File index
    // and volume ID identify the actual object. The std accessors are unstable.
    let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
    // SAFETY: `file` keeps the handle live; the API initializes the output on success.
    let info = unsafe {
        if GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) == 0 {
            return Err(io::Error::last_os_error());
        }
        info.assume_init()
    };
    if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
    Ok([u64::from(info.dwVolumeSerialNumber), index])
}

fn open_root(path: &Path) -> Result<File> {
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    options.read(true);
    #[cfg(windows)]
    // An open root without FILE_SHARE_DELETE prevents replacement during staging.
    options
        .access_mode(0)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
    let root = options.open(path).map_err(|_| Error::Folder)?;
    if !root.metadata().is_ok_and(|m| m.is_dir()) {
        return Err(Error::Folder);
    }
    Ok(root)
}

impl Directory {
    pub(super) fn picked(path: &Path) -> Result<Self> {
        if !path.is_absolute() {
            return Err(Error::Folder);
        }
        let path = path.canonicalize().map_err(|_| Error::Folder)?;
        if path.to_str().is_none() {
            return Err(Error::Folder);
        }
        let identity = identity(&open_root(&path)?).map_err(|_| Error::Folder)?;
        Ok(Self { path, identity })
    }

    pub(super) fn display(&self) -> String {
        let path = self.path.to_string_lossy();
        #[cfg(windows)]
        if let Some(rest) = path.strip_prefix(r"\\?\") {
            return rest
                .strip_prefix("UNC\\")
                .map(|unc| format!(r"\\{unc}"))
                .unwrap_or_else(|| rest.to_string());
        }
        path.into_owned()
    }

    fn verify(&self) -> Result<File> {
        // Never recreate a disconnected drive's path or follow a replacement
        // symlink/junction. Compare the canonical destination chosen by the user.
        let root = open_root(&self.path)?;
        if self.path.canonicalize().map_err(|_| Error::Folder)? != self.path
            || identity(&root).map_err(|_| Error::Folder)? != self.identity
        {
            return Err(Error::Folder);
        }
        Ok(root)
    }

    pub(super) fn key(&self) -> String {
        format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(self).expect("UTF-8 directory"))
        )
    }

    fn grant_path(data: &Path, id: Uuid) -> PathBuf {
        data.join(format!("auto-export-{id}.json"))
    }

    // A copied SQLite file cannot authorize writes by supplying its own path.
    // Grant files contain only the chosen root and its local identity.
    pub(super) fn grant(&self, data: &Path, id: Uuid) -> Result<()> {
        let _root = self.verify()?;
        // Probe only on explicit opt-in. Browsing or cancelling writes nothing.
        stage(&self.path)?.close().map_err(|_| Error::Write)?;
        let mut file = NamedTempFile::new_in(data).map_err(|_| Error::Settings)?;
        serde_json::to_writer(&mut file, self).map_err(|_| Error::Settings)?;
        file.as_file().sync_all().map_err(|_| Error::Settings)?;
        file.persist_noclobber(Self::grant_path(data, id))
            .map_err(|_| Error::Settings)?;
        Ok(())
    }

    pub(super) fn load(data: &Path, id: &str) -> Result<Self> {
        let path = Self::grant_path(data, id.parse().map_err(|_| Error::Folder)?);
        let meta = path.symlink_metadata().map_err(|_| Error::Folder)?;
        if !meta.is_file() || meta.len() > 64 * 1024 {
            return Err(Error::Folder);
        }
        serde_json::from_reader(File::open(path).map_err(|_| Error::Folder)?)
            .map_err(|_| Error::Folder)
    }

    pub(super) fn revoke(data: &Path, id: &str) {
        if let Ok(id) = id.parse() {
            let _ = fs::remove_file(Self::grant_path(data, id));
        }
    }
}

// Keep enough room for a long multibyte title, the stable ID and extension
// under the 255-byte component limit. A pattern is text, never a subpath.
fn filename_char(c: char) -> bool {
    c.is_alphanumeric() || " _-()[]".contains(c)
}

pub(super) fn valid_pattern(pattern: &str) -> bool {
    if pattern.trim().is_empty() || pattern.len() > 96 {
        return false;
    }
    let mut tokens = vec!["{date}", "{time}", "{title}"];
    let mut parts = pattern.split('{');
    if !parts.next().unwrap_or_default().chars().all(filename_char) {
        return false;
    }
    for part in parts {
        let Some(index) = tokens
            .iter()
            .position(|token| part.starts_with(&token[1..]))
        else {
            return false;
        };
        let length = tokens.swap_remove(index).len() - 1;
        if !part[length..].chars().all(filename_char) {
            return false;
        }
    }
    true
}

fn stem(pattern: &str, title: &str, created_at: DateTime<Utc>) -> Result<String> {
    if !valid_pattern(pattern) {
        return Err(Error::Settings);
    }
    let mut safe = String::new();
    for c in title.trim().chars() {
        if safe.len() + c.len_utf8() > 80 {
            break;
        }
        safe.push(if filename_char(c) { c } else { '_' });
    }
    let local = created_at.with_timezone(&Local);
    let expanded = pattern
        .replace("{date}", &local.format("%Y-%m-%d").to_string())
        .replace("{time}", &local.format("%H-%M-%S").to_string())
        .replace("{title}", if safe.is_empty() { "Meeting" } else { &safe });
    Ok(expanded.trim().to_string())
}

#[derive(sqlx::FromRow)]
pub(super) struct Receipt {
    pub filename: String,
    pub digest: String,
    pub pending_digest: Option<String>,
}

// Include the file ID as well as its bytes. An unrelated replacement at
// the same path can contain identical text, especially a title-only export.
fn receipt_hash(file: &File) -> Result<Sha256> {
    let [volume, index] = identity(file).map_err(|_| Error::Write)?;
    Ok(Sha256::new()
        .chain_update(volume.to_le_bytes())
        .chain_update(index.to_le_bytes()))
}

pub(super) struct Destination {
    pub directory: Directory,
    pub meeting_id: String,
    pub title: String,
    pub created_at: DateTime<Utc>,
    pub format: Format,
    pub pattern: String,
    pub receipt: Option<Receipt>,
    #[cfg(test)]
    pub pause: Option<Pause>,
}

fn stage(folder: &Path) -> Result<NamedTempFile> {
    let mut options = OpenOptions::new();
    options.create_new(true).write(true).read(true);
    #[cfg(windows)]
    options.share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    tempfile::Builder::new()
        .prefix(".meetily-")
        .rand_bytes(16)
        .make_in(folder, |path| options.open(path))
        .map_err(|_| Error::Write)
}

impl Destination {
    fn filename(&self) -> Result<String> {
        let tag = format!("{:x}", Sha256::digest(self.meeting_id.as_bytes()));
        let suffix = format!("~{}.{}", &tag[..12], self.format.extension());
        if let Some(receipt) = &self.receipt {
            // Revalidate DB data, including the meeting-specific suffix, before
            // using it as a leaf. Even a damaged receipt cannot select a path.
            let base = receipt
                .filename
                .strip_suffix(&suffix)
                .ok_or(Error::Conflict)?;
            if base.is_empty() || base.len() > 210 || !base.chars().all(filename_char) {
                return Err(Error::Conflict);
            }
            return Ok(receipt.filename.clone());
        }
        let base = stem(&self.pattern, &self.title, self.created_at)?;
        for number in 1..=32 {
            let name = if number == 1 {
                format!("{base}{suffix}")
            } else {
                format!("{base} ({number}){suffix}")
            };
            match self.directory.path.join(&name).symlink_metadata() {
                Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(name),
                Err(_) => return Err(Error::Write),
                Ok(_) => continue,
            }
        }
        Err(Error::Conflict)
    }

    pub(super) fn prepare(self, bytes: Vec<u8>) -> Result<Prepared> {
        if bytes.len() > MAX_BYTES {
            return Err(Error::TooLarge);
        }
        if !self.format.accepts(&bytes) {
            return Err(Error::Render);
        }
        let root = self.directory.verify()?;
        let filename = self.filename()?;
        let path = self.directory.path.join(&filename);
        let mut confirmed = self
            .receipt
            .as_ref()
            .map(|r| r.digest.clone())
            .unwrap_or_default();
        let previous = match path.symlink_metadata() {
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(_) => return Err(Error::Write),
            Ok(metadata) => {
                let receipt = self.receipt.ok_or(Error::Conflict)?;
                if !metadata.is_file() || metadata.len() > MAX_BYTES as u64 {
                    return Err(Error::Conflict);
                }
                let mut options = OpenOptions::new();
                options.read(true);
                #[cfg(windows)]
                // Decline to race an editor or follow a replacement link.
                options
                    .share_mode(FILE_SHARE_READ)
                    .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
                let current = options.open(&path).map_err(|_| Error::Write)?;
                if !same_file(&path, &current, &metadata) {
                    return Err(Error::Conflict);
                }
                let mut hash = receipt_hash(&current)?;
                io::copy(&mut (&current).take(MAX_BYTES as u64 + 1), &mut hash)
                    .map_err(|_| Error::Write)?;
                // A crash, lost acknowledgement or an ambiguous OS error can
                // leave either file at this name. Carry forward only the one
                // whose identity AND bytes we actually verified, never a path.
                let observed = format!("{:x}", hash.finalize());
                if observed != receipt.digest && receipt.pending_digest.as_ref() != Some(&observed)
                {
                    return Err(Error::Conflict);
                }
                confirmed = observed;
                Some((current, metadata))
            }
        };
        let mut file = stage(&self.directory.path)?;
        file.write_all(&bytes).map_err(|_| Error::Write)?;
        #[cfg(test)]
        pause_at(&self.pause, Stage::Sync);
        file.as_file().sync_all().map_err(|_| Error::Write)?;
        let staged = file.as_file().metadata().map_err(|_| Error::Write)?;
        if staged.len() != bytes.len() as u64 {
            return Err(Error::Write);
        }
        let digest = format!(
            "{:x}",
            receipt_hash(file.as_file())?.chain_update(bytes).finalize()
        );
        Ok(Prepared {
            receipt: Publication {
                meeting_id: self.meeting_id,
                directory_key: self.directory.key(),
                format: self.format,
                filename,
                confirmed,
                digest,
            },
            directory: self.directory,
            previous,
            staged,
            file,
            _root: root,
            #[cfg(test)]
            pause: self.pause,
        })
    }
}

/// Only this metadata crosses the database boundary. In particular, dropping a
/// staged file or closing a handle can itself wait on the destination.
#[derive(Clone)]
pub(super) struct Publication {
    pub meeting_id: String,
    pub directory_key: String,
    pub format: Format,
    pub filename: String,
    pub confirmed: String,
    pub digest: String,
}

pub(super) struct Prepared {
    pub receipt: Publication,
    directory: Directory,
    previous: Option<(File, Metadata)>,
    staged: Metadata,
    file: NamedTempFile,
    _root: File,
    #[cfg(test)]
    pause: Option<Pause>,
}

fn same_file(path: &Path, held: &File, expected: &Metadata) -> bool {
    let Ok(now) = path.symlink_metadata() else {
        return false;
    };
    if !now.is_file()
        || now.len() != expected.len()
        || now.modified().ok() != expected.modified().ok()
    {
        return false;
    }
    let Ok(id) = identity(held) else { return false };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        [now.dev(), now.ino()] == id
            && now.ctime() == expected.ctime()
            && now.ctime_nsec() == expected.ctime_nsec()
    }
    #[cfg(windows)]
    {
        OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
            .and_then(|f| identity(&f))
            .is_ok_and(|current| current == id)
    }
}

impl Prepared {
    // Probes may stall just like the rename. Ask for the final go-ahead *after*
    // these checks. No SQL statement, transaction or pool checkout covers I/O.
    pub(super) fn publish(self, authorize: impl FnOnce() -> Result<bool>) -> Result<bool> {
        #[cfg(test)]
        pause_at(&self.pause, Stage::Verify);
        let _root = self.directory.verify()?;
        let target = self.directory.path.join(&self.receipt.filename);
        if !same_file(self.file.path(), self.file.as_file(), &self.staged) {
            return Err(Error::Write);
        }
        if let Some((held, expected)) = &self.previous {
            if !same_file(&target, held, expected) {
                return Err(Error::Conflict);
            }
        }
        if !authorize()? {
            return Ok(false);
        }
        // Point of no return. A later edit schedules a new document; disabling
        // or deleting cannot recall an operation handed to the filesystem.
        #[cfg(test)]
        pause_at(&self.pause, Stage::Issued);
        if let Some((held, _)) = self.previous {
            // Windows MoveFileExW can fail with ACCESS_DENIED even when an
            // existing handle was opened with FILE_SHARE_DELETE.
            drop(held);
            self.file.persist(target).map_err(|_| Error::Write)?;
        } else {
            self.file.persist_noclobber(target).map_err(|e| {
                if e.error.kind() == io::ErrorKind::AlreadyExists {
                    Error::Conflict
                } else {
                    Error::Write
                }
            })?;
        }
        #[cfg(test)]
        pause_at(&self.pause, Stage::Published);
        Ok(true)
    }
}
