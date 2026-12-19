fn main() {
    // The test-only sqlx::migrate! macros embed the desktop migrations.
    // Track the directory so stable Rust also sees newly added migrations.
    println!("cargo:rerun-if-changed=../frontend/src-tauri/migrations");
}
