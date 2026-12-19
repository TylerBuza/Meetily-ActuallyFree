//! The local main WebView owns Settings. There is no corresponding MCP
//! method or client-initiated approval dialog.
use crate::{paths::install_data_root, state::AppState};
use meetily_mcp::access::{self, Approval, Error, Page, Selection, SettingsStatus, Setup};
use std::future::Future;
use std::time::Duration;
use tauri::{State, WebviewWindow};
use tokio::sync::Mutex;

// Navigation can detach the JS caller. Order later status reads and revokes
// behind an in-flight approval, independently of that caller's lifetime.
static ADMIN: Mutex<()> = Mutex::const_new(());

fn may_manage(label: &str, url: &url::Url) -> bool {
    if label != "main" {
        return false;
    }
    match (url.scheme(), url.host_str(), url.port()) {
        ("tauri", Some("localhost"), None) => true,
        ("http" | "https", Some("tauri.localhost"), None) => true,
        ("http", Some("localhost"), Some(3118)) => cfg!(debug_assertions),
        _ => false,
    }
}

fn check_window(window: &WebviewWindow) -> Result<(), String> {
    if window
        .url()
        .is_ok_and(|url| may_manage(window.label(), &url))
    {
        Ok(())
    } else {
        Err("forbidden".into())
    }
}

fn code(error: Error) -> String {
    match error {
        Error::Changed => "changed",
        Error::Profile => "profile",
        Error::Existing => "existing",
        Error::Database => "database",
        _ => "denied",
    }
    .into()
}

// Bound waits for the app pool, including while a status read or approval
// holds ADMIN ahead of a revoke. Approval publishes after its final await.
async fn database<T>(work: impl Future<Output = access::Result<T>>) -> Result<T, String> {
    tokio::time::timeout(Duration::from_secs(5), work)
        .await
        .map_err(|_| code(Error::Database))?
        .map_err(code)
}

#[tauri::command]
pub async fn mcp_access_status(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<SettingsStatus, String> {
    check_window(&window)?;
    let _guard = ADMIN.lock().await;
    database(access::status(
        state.db_manager.pool(),
        &install_data_root(),
    ))
    .await
}

#[tauri::command]
pub async fn mcp_access_meetings(
    window: WebviewWindow,
    state: State<'_, AppState>,
    query: String,
    offset: u32,
) -> Result<Page, String> {
    check_window(&window)?;
    database(access::choices(
        state.db_manager.pool(),
        &install_data_root(),
        &query,
        offset,
    ))
    .await
}

#[tauri::command]
pub async fn mcp_access_review(
    window: WebviewWindow,
    state: State<'_, AppState>,
    meetings: Vec<Selection>,
) -> Result<String, String> {
    check_window(&window)?;
    database(access::review(
        state.db_manager.pool(),
        &install_data_root(),
        &meetings,
    ))
    .await
}

#[tauri::command]
pub async fn mcp_access_approve(
    window: WebviewWindow,
    state: State<'_, AppState>,
    approval: Approval,
) -> Result<Setup, String> {
    check_window(&window)?;
    let _guard = ADMIN.lock().await;
    let command = std::env::current_exe().map_err(|_| "profile".to_owned())?;
    database(access::approve(
        state.db_manager.pool(),
        &command,
        &install_data_root(),
        approval,
    ))
    .await
}

#[tauri::command]
pub async fn mcp_access_revoke(window: WebviewWindow) -> Result<(), String> {
    check_window(&window)?;
    let _guard = ADMIN.lock().await;
    access::revoke(&install_data_root()).map_err(code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_main_local_webview_manages_mcp_access() {
        let dev = url::Url::parse("http://localhost:3118/settings").unwrap();
        assert_eq!(may_manage("main", &dev), cfg!(debug_assertions));
        for origin in [
            "tauri://localhost/settings",
            "http://tauri.localhost/settings",
            "https://tauri.localhost/settings",
        ] {
            let url = url::Url::parse(origin).unwrap();
            assert!(may_manage("main", &url));
            assert!(!may_manage("minibar", &url));
        }
        for origin in [
            "https://tauri.localhost.invalid/settings",
            "https://tauri.localhost:8888/settings",
            "http://localhost:11434/",
            "https://example.org/",
        ] {
            assert!(!may_manage("main", &url::Url::parse(origin).unwrap()));
        }
    }
}
