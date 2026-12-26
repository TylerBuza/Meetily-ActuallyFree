//! Local Cohere Transcribe 2 models for Post-Call/Retranscription only.
//!
//! Native inference lives in the pinned `cohere-helper` process. This module
//! owns only the catalog, process lifecycle, and transient wire conversion.

use anyhow::{anyhow, bail, Context, Result};
use once_cell::sync::Lazy;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use uuid::Uuid;

use crate::audio::common::BatchCancelToken;
use crate::whisper_engine::ModelStatus;

pub mod commands;

pub const COHERE_PROVIDER: &str = "cohere-local";
const UNLOAD_TIMEOUT: Duration = Duration::from_secs(30);
const REQUEST_POLL: Duration = Duration::from_millis(25);

#[derive(Clone, Copy, Debug)]
pub struct CohereModelSpec {
    pub id: &'static str,
    pub file_name: &'static str,
    pub url: &'static str,
    pub size_bytes: u64,
    pub sha256: &'static str,
    pub size_mb: u32,
}

pub const COHERE_MODELS: [CohereModelSpec; 2] = [
    CohereModelSpec {
        id: "cohere-transcribe-2.0",
        file_name: "cohere-transcribe-2.0-Q8_0.gguf",
        url: "https://huggingface.co/handy-computer/cohere-transcribe-2.0-gguf/resolve/c5ee570b152bafdede71a08da15a10526d889209/cohere-transcribe-2.0-Q8_0.gguf",
        size_bytes: 2_352_361_856,
        sha256: "5541edf296d1c2eac72aa299d653ad750dc1161c8986e1a3df560c3f1507d9ca",
        size_mb: 2_243,
    },
    CohereModelSpec {
        id: "cohere-transcribe-2.0-nano",
        file_name: "cohere-transcribe-2.0-nano-Q8_0.gguf",
        url: "https://huggingface.co/handy-computer/cohere-transcribe-2.0-nano-gguf/resolve/e964315c3683c5c767418452ccce0819f455ac11/cohere-transcribe-2.0-nano-Q8_0.gguf",
        size_bytes: 527_797_280,
        sha256: "2afb16bce03e75f2c25aefc3dbc0eaba8734a98a6ddb3bba50147d6b6fcbcd89",
        size_mb: 503,
    },
];

#[derive(Debug, Clone, Serialize)]
pub struct CohereModelInfo {
    pub name: String,
    pub path: PathBuf,
    pub size_mb: u32,
    pub status: ModelStatus,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CohereWord {
    pub text: String,
    pub start_ms: i64,
    pub end_ms: i64,
}

#[derive(Debug, Clone, Default)]
pub struct CohereTranscript {
    pub text: String,
    pub words: Vec<CohereWord>,
}

pub fn model_spec(id: &str) -> Result<&'static CohereModelSpec> {
    COHERE_MODELS
        .iter()
        .find(|spec| spec.id == id)
        .ok_or_else(|| anyhow!("Unknown Cohere model '{id}'"))
}

pub fn model_dir() -> PathBuf {
    if let Ok(directory) = std::env::var("MEETILY_COHERE_MODEL_DIR") {
        return PathBuf::from(directory);
    }
    crate::paths::models_dir().join("cohere")
}

pub fn model_path(id: &str) -> Result<PathBuf> {
    let spec = model_spec(id)?;
    let path = model_dir().join(spec.file_name);
    if !path.is_file() {
        bail!("Cohere model '{id}' is not installed; download it before retranscription");
    }
    Ok(path)
}

pub fn available_models() -> Vec<CohereModelInfo> {
    COHERE_MODELS
        .iter()
        .map(|spec| {
            let path = model_dir().join(spec.file_name);
            let status = match std::fs::metadata(&path) {
                Ok(metadata) if metadata.len() == spec.size_bytes => ModelStatus::Available,
                _ => ModelStatus::Missing,
            };
            CohereModelInfo {
                name: spec.id.to_string(),
                path,
                size_mb: spec.size_mb,
                status,
                description: format!(
                    "Local Cohere Transcribe 2 ({} Q8_0)",
                    if spec.id.ends_with("nano") {
                        "Nano"
                    } else {
                        "2B"
                    }
                ),
            }
        })
        .collect()
}

pub fn validate_language(language: Option<&str>) -> Result<Option<String>> {
    const SUPPORTED: [&str; 14] = [
        "ar", "de", "el", "en", "es", "fr", "it", "ja", "ko", "nl", "pl", "pt", "vi", "zh",
    ];
    match language.map(str::trim).filter(|value| !value.is_empty()) {
        None | Some("auto") => Ok(None),
        Some(value) if SUPPORTED.contains(&value) => Ok(Some(value.to_string())),
        Some(value) => bail!("Cohere Transcribe 2 does not support language '{value}'"),
    }
}

fn file_sha256(path: &Path, cancel: Option<&BatchCancelToken>) -> Result<String> {
    let mut file = File::open(path).with_context(|| format!("open {}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        if cancel.is_some_and(|token| token.is_cancelled()) {
            bail!("Cohere model verification cancelled");
        }
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

pub fn verify_file(path: &Path, spec: &CohereModelSpec) -> Result<()> {
    verify_file_with_cancel(path, spec, None)
}

pub(crate) fn verify_file_with_cancel(
    path: &Path,
    spec: &CohereModelSpec,
    cancel: Option<&BatchCancelToken>,
) -> Result<()> {
    let metadata =
        std::fs::metadata(path).with_context(|| format!("inspect {}", path.display()))?;
    if metadata.len() != spec.size_bytes {
        bail!(
            "Cohere model size mismatch for {}: expected {}, got {}",
            path.display(),
            spec.size_bytes,
            metadata.len()
        );
    }
    if file_sha256(path, cancel)? != spec.sha256 {
        bail!("Cohere model SHA-256 mismatch for {}", path.display());
    }
    Ok(())
}

fn target_triple() -> String {
    if let Ok(target) = std::env::var("TARGET") {
        return target;
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    return "aarch64-apple-darwin".into();
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    return "x86_64-apple-darwin".into();
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    return "x86_64-pc-windows-msvc".into();
    #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
    return "aarch64-pc-windows-msvc".into();
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    return "x86_64-unknown-linux-gnu".into();
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    return "aarch64-unknown-linux-gnu".into();
    #[allow(unreachable_code)]
    "unknown".into()
}

fn helper_binary_path() -> Result<PathBuf> {
    if let Ok(path) = std::env::var("MEETILY_COHERE_HELPER") {
        let path = PathBuf::from(path);
        if path.is_file() {
            return Ok(path);
        }
    }
    let executable = std::env::current_exe().context("resolve current executable")?;
    let directory = executable.parent().context("executable has no parent")?;
    let triple = target_triple();
    let bundled = if cfg!(windows) {
        directory.join(format!("cohere-helper-{triple}.exe"))
    } else {
        directory.join(format!("cohere-helper-{triple}"))
    };
    if bundled.is_file() {
        return Ok(bundled);
    }
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let root = manifest
        .parent()
        .and_then(|path| path.parent())
        .context("resolve workspace root")?;
    for candidate in [
        root.join("target/debug/cohere-helper"),
        root.join("target/release/cohere-helper"),
        root.join(".build-tools/target/debug/cohere-helper"),
        root.join(".build-tools/target/release/cohere-helper"),
    ] {
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    bail!("cohere-helper binary not found; build it or set MEETILY_COHERE_HELPER")
}

#[derive(Clone)]
struct ProcessHandle {
    child: Arc<Mutex<Child>>,
    reader: Arc<Mutex<Option<JoinHandle<()>>>>,
    temp_files: Arc<Mutex<HashSet<PathBuf>>>,
}

impl ProcessHandle {
    fn kill(&self) -> Result<()> {
        let mut first_error = None;
        {
            let mut child = self.child.lock().unwrap_or_else(|error| error.into_inner());
            if let Err(error) = child.kill() {
                if error.kind() != std::io::ErrorKind::InvalidInput {
                    first_error = Some(anyhow!("kill Cohere helper: {error}"));
                }
            }
            if let Err(error) = child.wait() {
                if first_error.is_none() {
                    first_error = Some(anyhow!("wait for Cohere helper: {error}"));
                }
            }
        }
        if let Some(reader) = self
            .reader
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take()
        {
            if reader.join().is_err() && first_error.is_none() {
                first_error = Some(anyhow!("Cohere helper reader panicked"));
            }
        }
        let paths: Vec<PathBuf> = self
            .temp_files
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .drain()
            .collect();
        for path in paths {
            if let Err(error) = std::fs::remove_file(&path) {
                if error.kind() != std::io::ErrorKind::NotFound && first_error.is_none() {
                    first_error = Some(anyhow!("remove temporary PCM {}: {error}", path.display()));
                }
            }
        }
        if let Some(error) = first_error {
            Err(error)
        } else {
            Ok(())
        }
    }
}

struct HelperClient {
    handle: ProcessHandle,
    stdin: ChildStdin,
    responses: Receiver<String>,
    next_id: u64,
}

impl HelperClient {
    fn start() -> Result<Self> {
        let mut command = Command::new(helper_binary_path()?);
        command
            .arg("serve")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;

            const CREATE_NO_WINDOW: u32 = 0x08000000;
            command.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = command.spawn().context("start cohere-helper")?;
        let stdin = child.stdin.take().context("helper stdin unavailable")?;
        let stdout = child.stdout.take().context("helper stdout unavailable")?;
        let (sender, responses) = std::sync::mpsc::channel();
        let reader = thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            loop {
                let mut line = String::new();
                match reader.read_line(&mut line) {
                    Ok(0) => break,
                    Ok(_) => {
                        if sender.send(line).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });
        Ok(Self {
            handle: ProcessHandle {
                child: Arc::new(Mutex::new(child)),
                reader: Arc::new(Mutex::new(Some(reader))),
                temp_files: Arc::new(Mutex::new(HashSet::new())),
            },
            stdin,
            responses,
            next_id: 1,
        })
    }

    fn request(
        &mut self,
        mut message: Value,
        cancel: Option<&BatchCancelToken>,
        timeout: Duration,
    ) -> Result<Value> {
        let id = self.next_id;
        self.next_id += 1;
        message["v"] = json!(1);
        message["id"] = json!(id);
        writeln!(self.stdin, "{message}")?;
        self.stdin.flush()?;
        let deadline = Instant::now() + timeout;
        loop {
            if cancel.is_some_and(|token| token.is_cancelled()) {
                self.handle.kill()?;
                bail!("Cohere helper cancelled");
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                self.handle.kill()?;
                bail!("Cohere helper request timed out");
            }
            match self.responses.recv_timeout(remaining.min(REQUEST_POLL)) {
                Ok(line) => {
                    let response: Value = serde_json::from_str(&line)?;
                    if response.get("v").and_then(Value::as_u64) != Some(1)
                        || response.get("id").and_then(Value::as_u64) != Some(id)
                    {
                        self.handle.kill()?;
                        bail!("stale or mismatched Cohere helper response");
                    }
                    if response.get("ok").and_then(Value::as_bool) != Some(true) {
                        let error = response
                            .get("error")
                            .and_then(Value::as_str)
                            .unwrap_or("unknown helper error");
                        return Err(anyhow!("Cohere helper: {error}"));
                    }
                    return Ok(response);
                }
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => {
                    self.handle.kill()?;
                    bail!("Cohere helper exited");
                }
            }
        }
    }

    fn load(&mut self, path: &Path, spec: &CohereModelSpec) -> Result<String> {
        let response = self.request(
            json!({
                "action": "load",
                "model": path,
                "sizeBytes": spec.size_bytes,
                "sha256": spec.sha256,
                "variant": spec.id,
            }),
            None,
            Duration::from_secs(300),
        )?;
        if response.get("arch").and_then(Value::as_str) != Some("cohere_v2")
            || response.get("variant").and_then(Value::as_str) != Some(spec.id)
        {
            self.handle.kill()?;
            bail!("Cohere helper returned the wrong model identity");
        }
        Ok(response
            .get("backend")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string())
    }

    fn make_temp_pcm(&self, samples: &[f32]) -> Result<PathBuf> {
        let path = std::env::temp_dir().join(format!(
            "meetily-cohere-{}-{}.f32",
            std::process::id(),
            Uuid::new_v4()
        ));
        let mut file = File::create(&path)?;
        for sample in samples {
            file.write_all(&sample.to_le_bytes())?;
        }
        file.sync_all()?;
        drop(file);
        self.handle
            .temp_files
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(path.clone());
        Ok(path)
    }

    fn remove_temp(&self, path: &Path) -> Result<()> {
        self.handle
            .temp_files
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(path);
        match std::fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(anyhow!("remove temporary PCM {}: {error}", path.display())),
        }
    }
}

impl Drop for HelperClient {
    fn drop(&mut self) {
        let _ = self.handle.kill();
    }
}

#[derive(Clone)]
struct HelperHandle {
    client: Arc<Mutex<HelperClient>>,
    handle: ProcessHandle,
    path: PathBuf,
}

#[derive(Clone)]
struct Resident {
    helper: HelperHandle,
    id: String,
    backend: String,
}

struct State {
    resident: Option<Resident>,
    loading: Option<HelperHandle>,
    active: usize,
    accepting: bool,
    transition_path: Option<PathBuf>,
}

struct EngineInner {
    state: Mutex<State>,
    changed: Condvar,
}

struct RunGuard {
    inner: Arc<EngineInner>,
}

impl Drop for RunGuard {
    fn drop(&mut self) {
        let mut state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        state.active = state.active.saturating_sub(1);
        self.inner.changed.notify_all();
    }
}

#[derive(Clone)]
pub struct CohereEngine {
    inner: Arc<EngineInner>,
}

impl CohereEngine {
    fn new() -> Self {
        Self {
            inner: Arc::new(EngineInner {
                state: Mutex::new(State {
                    resident: None,
                    loading: None,
                    active: 0,
                    accepting: true,
                    transition_path: None,
                }),
                changed: Condvar::new(),
            }),
        }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }

    pub fn is_path_busy(&self, path: &Path) -> bool {
        let state = self.lock();
        state.transition_path.as_deref() == Some(path)
            || state
                .resident
                .as_ref()
                .is_some_and(|resident| resident.helper.path.as_path() == path)
            || state
                .loading
                .as_ref()
                .is_some_and(|loading| loading.path.as_path() == path)
    }

    pub fn load_model_blocking(&self, id: &str) -> Result<()> {
        let spec = model_spec(id)?;
        let path = model_path(id)?;
        self.unload_blocking()?;
        let client = Arc::new(Mutex::new(HelperClient::start()?));
        let handle = client
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .handle
            .clone();
        let helper = HelperHandle {
            handle,
            client,
            path: path.clone(),
        };
        {
            let mut state = self.lock();
            state.loading = Some(helper.clone());
            state.transition_path = Some(path.clone());
            state.accepting = false;
            state.active += 1;
        }
        let _guard = RunGuard {
            inner: self.inner.clone(),
        };
        let loaded = helper
            .client
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .load(&path, spec);
        let mut state = self.lock();
        let load_is_current = state
            .loading
            .as_ref()
            .is_some_and(|loading| loading.path == path);
        state.loading = None;
        if !load_is_current {
            let _ = helper.handle.kill();
            return Err(anyhow!("Cohere load was cancelled"));
        }
        match loaded {
            Ok(backend) => {
                state.resident = Some(Resident {
                    helper,
                    id: id.to_string(),
                    backend,
                });
                state.transition_path = None;
                state.accepting = true;
                Ok(())
            }
            Err(error) => {
                state.transition_path = None;
                state.accepting = true;
                let _ = helper.handle.kill();
                Err(error)
            }
        }
    }

    pub fn unload_blocking(&self) -> Result<()> {
        let (resident, loading) = {
            let mut state = self.lock();
            state.accepting = false;
            if let Some(path) = state
                .resident
                .as_ref()
                .map(|resident| resident.helper.path.clone())
                .or_else(|| state.loading.as_ref().map(|loading| loading.path.clone()))
            {
                state.transition_path = Some(path);
            }
            (state.resident.clone(), state.loading.clone())
        };
        let mut failure = None;
        if let Some(resident) = &resident {
            if let Err(error) = resident.helper.handle.kill() {
                failure = Some(error);
            }
        }
        if let Some(loading) = &loading {
            if let Err(error) = loading.handle.kill() {
                if failure.is_none() {
                    failure = Some(error);
                }
            }
        }
        let mut state = self.lock();
        let deadline = Instant::now() + UNLOAD_TIMEOUT;
        while state.active > 0 {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                if failure.is_none() {
                    failure = Some(anyhow!("Timed out waiting for Cohere helper to exit"));
                }
                break;
            }
            let wait = self.inner.changed.wait_timeout(state, remaining);
            match wait {
                Ok((next, timeout)) => {
                    state = next;
                    if timeout.timed_out() && state.active > 0 && failure.is_none() {
                        failure = Some(anyhow!("Timed out waiting for Cohere helper to exit"));
                        break;
                    }
                }
                Err(error) => {
                    let (next, _) = error.into_inner();
                    state = next;
                    failure = Some(anyhow!("Cohere engine state lock failed"));
                    break;
                }
            }
        }
        if failure.is_some() || state.active > 0 {
            // Keep the resident and transition marker so a later unload or
            // removal can retry without deleting a possibly mapped GGUF.
            return Err(failure.unwrap_or_else(|| anyhow!("Cohere helper is still active")));
        }
        state.resident = None;
        state.loading = None;
        state.transition_path = None;
        drop(state);
        drop(resident);
        drop(loading);
        Ok(())
    }

    pub fn is_loaded(&self) -> bool {
        self.lock().resident.is_some()
    }

    pub fn current_model(&self) -> Option<String> {
        self.lock()
            .resident
            .as_ref()
            .map(|resident| resident.id.clone())
    }

    pub fn current_path(&self) -> Option<PathBuf> {
        self.lock()
            .resident
            .as_ref()
            .map(|resident| resident.helper.path.clone())
    }

    pub fn current_backend(&self) -> Option<String> {
        self.lock()
            .resident
            .as_ref()
            .map(|resident| resident.backend.clone())
    }

    pub(crate) fn infer_blocking(
        &self,
        samples: Vec<f32>,
        language: Option<String>,
        vocabulary: Option<&str>,
        cancel: Option<BatchCancelToken>,
    ) -> Result<CohereTranscript> {
        if vocabulary.is_some_and(|value| !value.trim().is_empty()) {
            bail!("Cohere Transcribe 2 does not support custom vocabulary");
        }
        let language = validate_language(language.as_deref())?;
        let client = {
            let mut state = self.lock();
            if !state.accepting {
                bail!("Cohere model is unloading");
            }
            let client = state
                .resident
                .as_ref()
                .ok_or_else(|| anyhow!("Cohere model is not loaded"))?
                .helper
                .client
                .clone();
            state.active += 1;
            client
        };
        let _guard = RunGuard {
            inner: self.inner.clone(),
        };
        let mut client = client.lock().unwrap_or_else(|error| error.into_inner());
        let path = client.make_temp_pcm(&samples)?;
        let response = client.request(
            json!({
                "action": "transcribe",
                "input": path.clone(),
                "language": language,
            }),
            cancel.as_ref(),
            Duration::from_secs(600),
        );
        let response = match response {
            Ok(response) => response,
            Err(error) => {
                let _ = client.handle.kill();
                return Err(error);
            }
        };
        client.remove_temp(&path)?;
        let text = response
            .get("text")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("Cohere helper returned no text"))?
            .to_string();
        let mut words = Vec::new();
        if let Some(rows) = response.get("words").and_then(Value::as_array) {
            for row in rows {
                words.push(CohereWord {
                    text: row
                        .get("text")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    start_ms: row
                        .get("startMs")
                        .and_then(Value::as_i64)
                        .ok_or_else(|| anyhow!("Cohere helper returned an invalid word start"))?,
                    end_ms: row
                        .get("endMs")
                        .and_then(Value::as_i64)
                        .ok_or_else(|| anyhow!("Cohere helper returned an invalid word end"))?,
                });
            }
        }
        Ok(CohereTranscript { text, words })
    }
}

pub static COHERE_ENGINE: Lazy<CohereEngine> = Lazy::new(CohereEngine::new);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_is_pinned_and_languages_are_checked() {
        assert_eq!(COHERE_MODELS.len(), 2);
        assert!(COHERE_MODELS
            .iter()
            .all(|spec| spec.url.contains("/resolve/") && spec.sha256.len() == 64));
        assert_eq!(validate_language(Some("auto")).unwrap(), None);
        assert_eq!(validate_language(Some("en")).unwrap(), Some("en".into()));
        assert!(validate_language(Some("auto-translate")).is_err());
        assert!(validate_language(Some("xx")).is_err());
    }

    #[test]
    fn unsupported_vocabulary_is_rejected_before_inference() {
        let engine = CohereEngine::new();
        let error = engine
            .infer_blocking(vec![0.0; 1600], Some("en".into()), Some("Meetily"), None)
            .unwrap_err();
        assert!(error.to_string().contains("vocabulary"));
    }

    /// Opt-in real-model qualification. Supply MEETILY_COHERE_MODEL_DIR,
    /// MEETILY_COHERE_HELPER, and MEETILY_COHERE_PCM (little-endian f32).
    #[test]
    #[ignore]
    fn real_helper_inference() {
        let engine = CohereEngine::new();
        engine
            .load_model_blocking("cohere-transcribe-2.0-nano")
            .expect("load real Cohere model");
        let pcm_path = std::env::var("MEETILY_COHERE_PCM").expect("MEETILY_COHERE_PCM");
        let bytes = std::fs::read(pcm_path).expect("read PCM fixture");
        let samples: Vec<f32> = bytes
            .chunks_exact(4)
            .map(|chunk| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
            .collect();
        let result = engine
            .infer_blocking(samples, Some("en".into()), None, None)
            .expect("real helper inference");
        assert!(!result.text.is_empty());
        assert!(!result.words.is_empty());
        engine.unload_blocking().expect("unload real helper");
    }
}
