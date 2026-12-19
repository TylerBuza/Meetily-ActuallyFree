//! The track fed to ASR. A mixed file, import or older row has no such evidence.
use super::recording_state::DeviceType;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(rename_all = "lowercase")]
pub enum CaptureSource {
    Mic,
    System,
}

/// Select the recording once for both batch jobs. Re-discovering the files
/// after choosing a track as the anchor could turn a vanishing pair into a
/// single-track replacement of the entire transcript.
#[derive(Debug)]
pub(crate) enum RecordingAudio {
    Separate {
        mic: PathBuf,
        system: PathBuf,
        playback: Option<PathBuf>,
    },
    Mixed(PathBuf),
}

impl RecordingAudio {
    pub fn in_folder(folder: &Path) -> anyhow::Result<Self> {
        let mic = folder.join("mic.mp4");
        let system = folder.join("system.mp4");
        let metadata = folder.join("metadata.json");
        let value = std::fs::read(&metadata)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok());
        let imported = value.as_ref().and_then(|v| v["source"].as_str()) == Some("import");
        let declared = value
            .as_ref()
            .and_then(|v| v["audio_file"].as_str())
            .filter(|name| !name.is_empty());
        let playback = match declared {
            // A metadata filename must stay inside the meeting directory.
            Some(name) => Some(folder.join(name)).filter(|path| {
                Path::new(name).file_name().is_some_and(|base| base == name) && is_playback(path)
            }),
            None => find_playback(folder),
        };
        // Older recordings can have the pair without metadata. Imported
        // audio is always mixed, even if files with reserved names appear.
        if !imported
            && (!metadata.exists() || value.is_some_and(|v| v.is_object()))
            && mic.is_file()
            && system.is_file()
        {
            return Ok(Self::Separate {
                mic,
                system,
                playback,
            });
        }
        playback.map(Self::Mixed).ok_or_else(|| {
            anyhow::anyhow!(
                "No audio file found that identifies a complete recording in {}",
                folder.display()
            )
        })
    }

    /// An explicit file outside the saved recording is a single input.
    /// A title prefix or the newest file in another folder cannot establish
    /// that its voices belong to this meeting.
    pub fn resolve(folder_path: Option<&str>, audio_path: Option<&Path>) -> anyhow::Result<Self> {
        let saved = folder_path.filter(|s| !s.is_empty()).map(Path::new);
        if let Some(folder) = saved.filter(|p| p.is_dir()) {
            if let Some(file) = audio_path {
                if file.parent() == Some(folder) {
                    if let Ok(recording) = Self::in_folder(folder) {
                        if recording.playback() == Some(file)
                            || (is_retained_track(file)
                                && matches!(recording, Self::Separate { .. }))
                        {
                            return Ok(recording);
                        }
                    }
                }
            } else {
                return Self::in_folder(folder);
            }
        }
        let file = audio_path
            .or(saved)
            .filter(|p| is_playback(p))
            .ok_or_else(|| anyhow::anyhow!("No complete recording found for this meeting"))?;
        Ok(Self::Mixed(file.to_owned()))
    }

    pub fn playback(&self) -> Option<&Path> {
        match self {
            Self::Separate { playback, .. } => playback.as_deref(),
            Self::Mixed(file) => Some(file),
        }
    }
}

fn is_retained_track(path: &Path) -> bool {
    path.file_name()
        .and_then(|s| s.to_str())
        .is_some_and(|name| {
            name.eq_ignore_ascii_case("mic.mp4") || name.eq_ignore_ascii_case("system.mp4")
        })
}

fn is_playback(path: &Path) -> bool {
    !is_retained_track(path)
        && path.file_name().is_some_and(|name| !name.to_string_lossy().starts_with('.'))
        && path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|ext| {
                super::AUDIO_EXTENSIONS
                    .iter()
                    .any(|known| known.eq_ignore_ascii_case(ext))
            })
        && path.is_file()
}

fn find_playback(folder: &Path) -> Option<PathBuf> {
    let preferred = folder.join("audio.mp4");
    if preferred.is_file() {
        return Some(preferred);
    }
    for ext in super::AUDIO_EXTENSIONS {
        let preferred = folder.join(format!("audio.{ext}"));
        if preferred.is_file() {
            return Some(preferred);
        }
    }
    let recording = folder.join("recording.mp4");
    if recording.is_file() {
        return Some(recording);
    }
    // A legacy single file can have an arbitrary name. Never choose between
    // multiple candidates by filesystem enumeration or modification time.
    let mut candidates = std::fs::read_dir(folder)
        .ok()?
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| is_playback(path));
    let only = candidates.next()?;
    candidates.next().is_none().then_some(only)
}

impl CaptureSource {
    pub fn from_device(device: &DeviceType) -> Option<Self> {
        match device {
            DeviceType::Microphone => Some(Self::Mic),
            DeviceType::System => Some(Self::System),
            DeviceType::Mixed => None,
        }
    }

    pub fn default_label(self) -> &'static str {
        match self {
            Self::Mic => "You",
            Self::System => "Guest",
        }
    }

    // An unrecognized recovery/IPC field must not cost the user a transcript.
    pub fn optional<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Option<Self>, D::Error> {
        let value = serde_json::Value::deserialize(input)?;
        Ok(match value.as_str() {
            Some("mic") => Some(Self::Mic),
            Some("system") => Some(Self::System),
            _ => None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::TranscriptSegment;
    use crate::audio::{recording_saver, transcription::TranscriptUpdate};
    use serde_json::json;

    #[test]
    fn recording_selection_never_guesses_a_meeting_or_an_ambiguous_track() {
        let folder = tempfile::tempdir().unwrap();
        let dir = folder.path();
        let first = dir.join("legacy.wav");
        let second = dir.join("older.m4a");
        for path in [&first, &second] {
            std::fs::write(path, b"fixture").unwrap();
        }
        assert!(RecordingAudio::resolve(None, None).is_err());
        assert!(RecordingAudio::resolve(dir.to_str(), None).is_err());
        assert_eq!(
            RecordingAudio::resolve(dir.to_str(), Some(&first))
                .unwrap()
                .playback(),
            Some(first.as_path())
        );
        let metadata = dir.join("metadata.json");
        std::fs::write(
            &metadata,
            br#"{"audio_file":"older.m4a","source":"import"}"#,
        )
        .unwrap();
        for name in ["mic.mp4", "system.mp4", "audio.mp4"] {
            std::fs::write(dir.join(name), b"fixture").unwrap();
        }
        let imported = RecordingAudio::in_folder(dir).unwrap();
        assert!(matches!(imported, RecordingAudio::Mixed(_)));
        assert_eq!(imported.playback(), Some(second.as_path()));
        std::fs::write(&metadata, br#"{"audio_file":"audio.mp4"}"#).unwrap();
        assert!(matches!(
            RecordingAudio::resolve(dir.to_str(), Some(&dir.join("audio.mp4"))).unwrap(),
            RecordingAudio::Separate { .. }
        ));
        assert!(
            matches!(RecordingAudio::resolve(dir.to_str(), Some(&first)).unwrap(),
            RecordingAudio::Mixed(p) if p == first)
        );
        std::fs::write(
            &metadata,
            br#"{"audio_file":"../audio.mp4","source":"import"}"#,
        )
        .unwrap();
        assert!(RecordingAudio::in_folder(dir).is_err());
    }

    #[test]
    fn capture_source_survives_the_native_history_event_and_save_payload() {
        for (device, label, expected) in [
            (DeviceType::Microphone, "Guest", "mic"),
            (DeviceType::System, "You", "system"),
            (DeviceType::System, "Casey", "system"),
        ] {
            let update = TranscriptUpdate {
                recording_id: "meeting-live".into(),
                text: "  Hello! 世界  ".into(),
                timestamp: "12:00:01".into(),
                source: label.into(),
                capture_source: CaptureSource::from_device(&device),
                matched_person_id: (label == "Casey").then(|| "p1".into()),
                sequence_id: 0,
                chunk_start_time: 1.125,
                is_partial: false,
                confidence: 0.95,
                audio_start_time: 1.125,
                audio_end_time: 2.0,
                duration: 0.875,
            };
            let event = serde_json::to_string(&update).unwrap();
            let history = recording_saver::TranscriptSegment::from(
                serde_json::from_str::<TranscriptUpdate>(&event).unwrap(),
            );
            let mut saved = serde_json::to_value(history).unwrap();
            assert!(saved.get("recording_id").is_none());
            assert_eq!(saved["capture_source"], expected);
            assert_eq!(saved["speaker"], label);
            assert_eq!(saved["matched_person_id"], json!(update.matched_person_id));
            assert_eq!(saved["sequence_id"], 0);
            saved["timestamp"] = saved["display_time"].clone();
            saved["speaker"] = json!("Speaker 1");
            saved["speaker_edited"] = json!(true);
            let segment: TranscriptSegment = serde_json::from_value(saved).unwrap();
            assert_eq!(segment.capture_source, update.capture_source);
            assert_eq!(segment.matched_person_id, update.matched_person_id);
            assert!(segment.speaker_edited);
            assert_eq!(segment.text, update.text);
            assert_eq!(segment.audio_start_time, Some(update.audio_start_time));
            assert_eq!(segment.audio_end_time, Some(update.audio_end_time));
        }
        assert_eq!(CaptureSource::from_device(&DeviceType::Mixed), None);
    }

    #[test]
    fn absent_mixed_or_invalid_metadata_never_classifies_or_drops_words() {
        let old = json!({
            "id": "line", "timestamp": "12:00:01", "text": "You", "speaker": "You",
            "source": "system"
        });
        let mut rows = vec![old.clone()];
        for invalid in [
            json!(null),
            json!("mixed"),
            json!("You"),
            json!(0),
            json!({"mic":null}),
        ] {
            let mut row = old.clone();
            row["capture_source"] = invalid;
            rows.push(row);
        }
        for row in rows {
            let segment: TranscriptSegment = serde_json::from_value(row).unwrap();
            assert_eq!(segment.capture_source, None);
            assert!(!segment.speaker_edited);
            assert_eq!(segment.text, "You");
            assert_eq!(segment.speaker.as_deref(), Some("You"));
        }
    }
}
