//! Stdio-only meeting access. Only the desktop commands call the grant writer.
//! The client process has no Tauri, database setup, or logging lifecycle.

pub mod access;
mod profile;
mod protocol;
mod reader;

use std::ffi::{OsStr, OsString};
use std::io::{self, IsTerminal};

const FLAG: &str = "--mcp-stdio";
const TOKEN: &str = "MEETILY_MCP_TOKEN";

fn requested(args: &[OsString], has_token: bool) -> bool {
    has_token
        || args.iter().any(|arg| {
            let arg = arg.to_string_lossy().to_ascii_lowercase();
            arg.trim().trim_start_matches(['-', '/']).starts_with("mcp")
                || arg.contains("--mcp")
                || arg.contains("meetily_mcp_token")
                || arg.contains("mcp1p.")
                || arg.contains("mcp1u.")
                || arg.trim() == "--stdio"
        })
}

fn redirected() -> bool {
    if io::stdin().is_terminal() || io::stdout().is_terminal() {
        return false;
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileType, FILE_TYPE_DISK, FILE_TYPE_PIPE,
        };
        use windows_sys::Win32::System::Console::{
            GetStdHandle, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
        };
        // A GUI-subsystem launch can have null standard handles. Rust treats
        // those as successful empty reads/writes; fail clearly instead.
        [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE]
            .into_iter()
            .all(|which| {
                // SAFETY: these are borrowed, process-owned standard handles.
                matches!(
                    unsafe { GetFileType(GetStdHandle(which)) },
                    FILE_TYPE_PIPE | FILE_TYPE_DISK
                )
            })
    }
    #[cfg(not(windows))]
    true
}

/// Called at the very start of both launchers. Even a malformed invocation
/// must stay out of Tauri's single-instance handoff.
pub fn dispatch() -> Option<i32> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if !requested(&args, std::env::var_os(TOKEN).is_some()) {
        return None;
    }

    // Do not send panic payloads, file names or system error dialogs to a
    // client. Normal desktop launches keep their existing diagnostics.
    std::panic::set_hook(Box::new(|_| {}));
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Diagnostics::Debug::{
            SetErrorMode, SEM_FAILCRITICALERRORS, SEM_NOGPFAULTERRORBOX, SEM_NOOPENFILEERRORBOX,
        };
        // SAFETY: this changes the error policy of this stdio process alone.
        unsafe {
            SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
        }
    }
    if args.len() != 1 || args[0] != OsStr::new(FLAG) || !redirected() {
        return Some(2);
    }
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
    else {
        return Some(1);
    };
    let mut server = protocol::Server::new(access::Credential::from_env());
    let result = runtime.block_on(server.serve(io::stdin().lock(), io::stdout().lock()));
    Some(if result.is_ok() { 0 } else { 1 })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn malformed_mcp_launches_cannot_fall_back_to_desktop_startup() {
        for arg in [
            FLAG,
            "--MCP-STDIO",
            "--mcp",
            "/mcp",
            "--mcp-stdio=bad",
            "--stdio",
            " --mcp-stdio --db",
            "--env=MEETILY_MCP_TOKEN",
            "--token=mcp1u.invalid",
        ] {
            assert!(requested(&["ignored".into(), arg.into()], false));
        }
        assert!(requested(&[], true));
        assert!(!requested(&[], false));
        assert!(!requested(&["--audio-capture-status".into()], false));
    }
}
