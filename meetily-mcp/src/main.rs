// Exercise the installed app's entry point (including redirected Windows GUI
// handles) without requiring the WebView, audio backends or bundled models.
#![cfg_attr(windows, windows_subsystem = "windows")]

fn main() {
    std::process::exit(meetily_mcp::dispatch().unwrap_or(2));
}
