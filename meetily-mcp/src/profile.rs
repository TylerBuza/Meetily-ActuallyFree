//! Select exactly the location the desktop approved. In particular, never
//! call install_data_root() from stdio: it creates directories and probes writes.
use crate::access::{Error, Result};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};

pub(crate) const GRANT_FILE: &str = "mcp-access-v1.json";
const DATABASE: &str = "meeting_minutes.sqlite";

pub(crate) fn locate(command: &Path, kind: &str) -> Result<PathBuf> {
    local_path(command)?;
    let root = match kind {
        #[cfg(not(target_os = "macos"))]
        "p" => command.parent().ok_or(Error::Profile)?.join("data"),
        "u" => dirs::data_dir()
            .or_else(dirs::home_dir)
            .ok_or(Error::Profile)?
            .join("Meetily"),
        _ => return Err(Error::Profile),
    };
    local_path(&root)?;
    Ok(root)
}

// An AppImage's inner executable lives at a transient mount point. Never
// turn APPIMAGE or another environment variable into a client command.
pub(crate) fn is_app_image() -> bool {
    cfg!(target_os = "linux") && std::env::var_os("APPIMAGE").is_some()
}

pub(crate) fn approved_location(command: &Path, root: &Path) -> Result<&'static str> {
    if is_app_image() {
        return Err(Error::Profile);
    }
    for kind in ["p", "u"] {
        if locate(command, kind).is_ok_and(|candidate| candidate == root) {
            return Ok(kind);
        }
    }
    Err(Error::Profile)
}

fn local_path(path: &Path) -> Result<()> {
    if !path.is_absolute() || path.to_str().is_none() {
        return Err(Error::Profile);
    }
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
        use windows_sys::Win32::System::WindowsProgramming::{
            DRIVE_FIXED, DRIVE_RAMDISK, DRIVE_REMOVABLE,
        };
        let Some(Component::Prefix(prefix)) = path.components().next() else {
            return Err(Error::Profile);
        };
        let (Prefix::Disk(drive) | Prefix::VerbatimDisk(drive)) = prefix.kind() else {
            return Err(Error::Profile);
        };
        let drive = [drive as u16, b':' as u16, b'\\' as u16, 0];
        // SAFETY: the fixed drive root is NUL-terminated and lives through the call.
        if !matches!(
            unsafe { GetDriveTypeW(drive.as_ptr()) },
            DRIVE_FIXED | DRIVE_RAMDISK | DRIVE_REMOVABLE
        ) {
            return Err(Error::Profile);
        }
    }
    Ok(())
}

/// No fallback or link following if a permission file, database or journal
/// has been redirected. Existence is optional only for journals and grants.
pub(crate) fn regular_file(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() && !redirected(&metadata) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        _ => Err(Error::Profile),
    }
}

fn redirected(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    metadata.is_symlink()
}

pub(crate) fn database(root: &Path) -> PathBuf {
    root.join(DATABASE)
}

/// Also check this before reading or removing the grant, even if the database
/// is missing. A link in place of `data` must not redirect a revoke.
pub(crate) fn checked_root(root: &Path) -> Result<PathBuf> {
    local_path(root)?;
    let dir = fs::symlink_metadata(root)?;
    if !dir.is_dir() || redirected(&dir) {
        return Err(Error::Profile);
    }
    let canonical = fs::canonicalize(root)?;
    local_path(&canonical)?;
    Ok(canonical)
}

/// Include file identity as well as location. Copying a profile or restoring
/// a different SQLite file over the same path needs a fresh approval.
pub(crate) fn identity(root: &Path) -> Result<String> {
    let canonical = checked_root(root)?;
    let path = database(root);
    if !regular_file(&path)? {
        return Err(Error::Profile);
    }
    for suffix in ["-journal", "-wal", "-shm"] {
        regular_file(&root.join(format!("{DATABASE}{suffix}")))?;
    }
    let mut hash = Sha256::new();
    hash.update(canonical.as_os_str().as_encoded_bytes());
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // Do not open/close a second file descriptor in the desktop process:
        // closing it can release that process's POSIX SQLite locks.
        let file = fs::metadata(&path)?;
        hash.update(file.dev().to_le_bytes());
        hash.update(file.ino().to_le_bytes());
        if let Ok(created) = file.created() {
            if let Ok(time) = created.duration_since(std::time::UNIX_EPOCH) {
                hash.update(time.as_nanos().to_le_bytes());
            }
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        let file = fs::File::open(&path)?;
        let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
        // SAFETY: the handle is owned here, and Windows fills all fields on success.
        let info = unsafe {
            if GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) == 0 {
                return Err(Error::Profile);
            }
            info.assume_init()
        };
        hash.update(info.dwVolumeSerialNumber.to_le_bytes());
        hash.update(info.nFileIndexHigh.to_le_bytes());
        hash.update(info.nFileIndexLow.to_le_bytes());
        hash.update(info.ftCreationTime.dwHighDateTime.to_le_bytes());
        hash.update(info.ftCreationTime.dwLowDateTime.to_le_bytes());
    }
    Ok(format!("{:x}", hash.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn portable_resolution_never_creates_or_searches_for_another_profile() {
        let install = tempfile::tempdir().unwrap();
        let exe = install.path().join("meetily");
        let data = install.path().join("data");
        #[cfg(not(target_os = "macos"))]
        assert_eq!(locate(&exe, "p").unwrap(), data);
        #[cfg(target_os = "macos")]
        assert!(locate(&exe, "p").is_err());
        assert!(locate(&exe, "../data").is_err());
        assert!(locate(Path::new("relative/meetily"), "p").is_err());
        assert!(identity(&data).is_err());
        assert!(!data.exists());
    }

    #[cfg(windows)]
    #[test]
    fn unc_and_device_prefixes_are_rejected_before_file_access() {
        for path in [
            r"\\server\share\Meetily",
            r"\\?\UNC\server\share",
            r"\\.\pipe\Meetily",
        ] {
            assert!(local_path(Path::new(path)).is_err());
        }
    }
}
