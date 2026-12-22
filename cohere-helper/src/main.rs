use anyhow::{anyhow, bail, Context, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use transcribe_cpp::{Backend, Model, ModelOptions, RunOptions, TimestampKind, TranscriptStyle};

const PROTOCOL_VERSION: u32 = 1;
const MAX_PCM_BYTES: usize = 2 * 1024 * 1024 * 1024;

struct LoadedModel {
    model: Model,
    backend: String,
    variant: String,
}

fn verify_file(path: &Path, expected_size: u64, expected_hash: &str) -> Result<()> {
    let metadata =
        std::fs::metadata(path).with_context(|| format!("inspect {}", path.display()))?;
    if metadata.len() != expected_size {
        bail!(
            "model size mismatch: expected {expected_size}, got {}",
            metadata.len()
        );
    }
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        use std::io::Read;
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
    }
    if format!("{:x}", hasher.finalize()) != expected_hash {
        bail!("model SHA-256 mismatch");
    }
    Ok(())
}

fn normalize_language(value: Option<&str>) -> Result<Option<String>> {
    const SUPPORTED: [&str; 14] = [
        "ar", "de", "el", "en", "es", "fr", "it", "ja", "ko", "nl", "pl", "pt", "vi", "zh",
    ];
    match value.map(str::trim).filter(|value| !value.is_empty()) {
        None | Some("auto") => Ok(None),
        Some(value) if SUPPORTED.contains(&value) => Ok(Some(value.to_string())),
        Some(value) => bail!("unsupported language '{value}'"),
    }
}

fn load_model(request: &Value) -> Result<LoadedModel> {
    let path = request
        .get("model")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .ok_or_else(|| anyhow!("load requires an absolute model path"))?;
    if !path.is_absolute() {
        bail!("model path must be absolute");
    }
    let expected_size = request
        .get("sizeBytes")
        .and_then(Value::as_u64)
        .ok_or_else(|| anyhow!("load requires sizeBytes"))?;
    let expected_hash = request
        .get("sha256")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("load requires sha256"))?;
    let expected_variant = request
        .get("variant")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("load requires variant"))?;
    verify_file(&path, expected_size, expected_hash)?;

    // AUTO probes the helper's compiled backend set and uses CPU only when no
    // usable GPU initializes. Post-initialization failures are not retried.
    let model = Model::load_with(
        &path,
        &ModelOptions {
            backend: Backend::Auto,
            ..Default::default()
        },
    )
    .with_context(|| format!("load {}", path.display()))?;
    if model.arch() != "cohere_v2" || model.variant() != expected_variant {
        bail!(
            "model identity mismatch: arch={} variant={}",
            model.arch(),
            model.variant()
        );
    }
    let backend = model.backend();
    let variant = model.variant();
    Ok(LoadedModel {
        model,
        backend: backend.clone(),
        variant,
    })
}

fn read_pcm(path: &Path) -> Result<Vec<f32>> {
    if !path.is_absolute() {
        bail!("input path must be absolute");
    }
    let bytes = std::fs::read(path).with_context(|| format!("read PCM {}", path.display()))?;
    if bytes.is_empty() || bytes.len() % 4 != 0 {
        bail!("PCM input must contain a nonzero multiple of four bytes");
    }
    if bytes.len() > MAX_PCM_BYTES {
        bail!("PCM input exceeds the helper resource limit");
    }
    Ok(bytes
        .chunks_exact(4)
        .map(|chunk| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
        .collect())
}

fn transcribe(loaded: &LoadedModel, request: &Value) -> Result<Value> {
    let input = request
        .get("input")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .ok_or_else(|| anyhow!("transcribe requires an input path"))?;
    let samples = read_pcm(&input)?;
    let language = normalize_language(request.get("language").and_then(Value::as_str))?;
    let mut session = loaded.model.session().context("create session")?;
    let options = RunOptions {
        timestamps: TimestampKind::Word,
        language,
        transcript_style: TranscriptStyle::Verbatim,
        ..Default::default()
    };
    let result = session
        .run(&samples, &options)
        .map_err(|error| anyhow!("inference failed: {error}"))?;
    if session.was_truncated() {
        bail!("inference was truncated; partial transcript discarded");
    }
    let duration_ms = (samples.len() as i64 * 1000 / 16_000).max(0);
    let mut words = Vec::with_capacity(result.words.len());
    for word in result.words {
        if word.t0_ms < 0
            || word.t1_ms < word.t0_ms
            || word.t0_ms > duration_ms
            || word.t1_ms > duration_ms
        {
            bail!("invalid word interval {}..{}", word.t0_ms, word.t1_ms);
        }
        words.push(json!({
            "text": word.text,
            "startMs": word.t0_ms,
            "endMs": word.t1_ms,
        }));
    }
    Ok(json!({
        "text": result.text,
        "words": words,
        "backend": loaded.backend,
    }))
}

fn handle_request(loaded: &mut Option<LoadedModel>, request: &Value) -> (Value, bool) {
    let id = request.get("id").and_then(Value::as_u64).unwrap_or(0);
    let action = request.get("action").and_then(Value::as_str).unwrap_or("");
    let result = match action {
        "load" => load_model(request).map(|loaded_model| {
            let response = json!({
                "backend": loaded_model.backend,
                "variant": loaded_model.variant,
                "arch": "cohere_v2",
            });
            *loaded = Some(loaded_model);
            response
        }),
        "transcribe" => loaded
            .as_ref()
            .ok_or_else(|| anyhow!("no model is loaded"))
            .and_then(|loaded_model| transcribe(loaded_model, request)),
        "status" => Ok(json!({
            "loaded": loaded.is_some(),
            "backend": loaded.as_ref().map(|loaded| loaded.backend.clone()),
            "variant": loaded.as_ref().map(|loaded| loaded.variant.clone()),
        })),
        "shutdown" => {
            // Drop the model before acknowledging process exit.
            loaded.take();
            Ok(json!({}))
        }
        _ => Err(anyhow!("unknown action '{action}'")),
    };
    let shutdown = action == "shutdown";
    let response = match result {
        Ok(fields) => {
            let mut response = json!({"v": PROTOCOL_VERSION, "id": id, "ok": true});
            if let Value::Object(fields) = fields {
                response.as_object_mut().unwrap().extend(fields);
            }
            response
        }
        Err(error) => json!({
            "v": PROTOCOL_VERSION,
            "id": id,
            "ok": false,
            "error": error.to_string(),
        }),
    };
    (response, shutdown)
}

fn main() -> Result<()> {
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    let mut loaded = None;
    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let request: Value = match serde_json::from_str(&line) {
            Ok(request) => request,
            Err(error) => {
                writeln!(
                    stdout,
                    "{}",
                    json!({"v": PROTOCOL_VERSION, "id": 0, "ok": false, "error": format!("invalid JSON: {error}")})
                )?;
                stdout.flush()?;
                continue;
            }
        };
        if request.get("v").and_then(Value::as_u64) != Some(PROTOCOL_VERSION as u64) {
            let id = request.get("id").and_then(Value::as_u64).unwrap_or(0);
            writeln!(
                stdout,
                "{}",
                json!({"v": PROTOCOL_VERSION, "id": id, "ok": false, "error": "unsupported protocol version"})
            )?;
            stdout.flush()?;
            continue;
        }
        let (response, shutdown) = handle_request(&mut loaded, &request);
        writeln!(stdout, "{response}")?;
        stdout.flush()?;
        if shutdown {
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pcm_reader_rejects_invalid_lengths() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("bad.f32");
        std::fs::write(&path, [0u8, 1, 2]).unwrap();
        assert!(read_pcm(&path).is_err());
    }

    #[test]
    fn language_validation_is_fail_closed() {
        assert_eq!(normalize_language(Some("auto")).unwrap(), None);
        assert!(normalize_language(Some("auto-translate")).is_err());
        assert!(normalize_language(Some("ru")).is_err());
    }
}
