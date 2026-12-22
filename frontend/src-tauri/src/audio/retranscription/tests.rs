use super::*;
use crate::audio::batch::BatchTranscript;
use crate::audio::{common::create_transcript_segments, constants::AUDIO_EXTENSIONS};

#[derive(Debug)]
enum Call {
    Load,
    Infer(u8, tokio::sync::oneshot::Sender<bool>),
    Unload,
}

struct ControlledEngine(tokio::sync::mpsc::UnboundedSender<Call>);

impl BatchEngine for ControlledEngine {
    async fn infer(
        &self,
        samples: Vec<f32>,
        language: Option<String>,
        vocabulary: Option<&str>,
        _cancel: Option<crate::audio::common::BatchCancelToken>,
    ) -> Result<BatchTranscript> {
        assert_eq!(language.as_deref(), Some("en"));
        assert_eq!(vocabulary, Some("Meetily"));
        let segment = (samples[0] * 10.0).round() as u8;
        let (complete, completed) = tokio::sync::oneshot::channel();
        self.0.send(Call::Infer(segment, complete)).unwrap();
        ensure!(completed.await?, "controlled inference error");
        Ok(BatchTranscript {
            text: format!("segment {segment}"),
            confidence: Some(1.0),
            words: Vec::new(),
        })
    }

    async fn unload(&self) -> Result<()> {
        self.0.send(Call::Unload).unwrap();
        Ok(())
    }
}

fn controlled_asr(
    id: &'static str,
    load_gate: Option<std::sync::mpsc::Receiver<()>>,
) -> (
    tokio::sync::mpsc::UnboundedReceiver<Call>,
    tokio::task::JoinHandle<Result<Vec<TranscriptSegment>>>,
) {
    let (calls, log) = tokio::sync::mpsc::unbounded_channel();
    let load_gate = load_gate.map(std::sync::Mutex::new);
    let batch = Batch::with_loader(Control::Job(id.into()), move || {
        calls.send(Call::Load).unwrap();
        if let Some(gate) = &load_gate {
            gate.lock()
                .unwrap()
                .recv_timeout(std::time::Duration::from_secs(5))?;
        }
        Ok(ControlledEngine(calls.clone()))
    });
    let segments = (1..=3)
        .map(|index| {
            let start = f64::from(index) * 1000.0;
            (
                SpeechSegment {
                    samples: vec![index as f32 / 10.0; 3200],
                    start_timestamp_ms: start,
                    end_timestamp_ms: start + 200.0,
                    confidence: 1.0,
                },
                Some(if index == 1 {
                    CaptureSource::Mic
                } else {
                    CaptureSource::System
                }),
            )
        })
        .collect();
    let audio = Prepared {
        segments,
        duration_seconds: 4.0,
        recording_start: test_recording_start(),
    };
    let task = tokio::spawn(async move {
        QUEUE.turn(id).await.map_err(anyhow::Error::msg)?;
        let result = transcribe(id, batch, Some("en".into()), Some("Meetily".into()), audio).await;
        QUEUE.finish(
            id,
            result.as_ref().map(|_| ()).map_err(|e| format!("{e:#}")),
        );
        result
    });
    (log, task)
}

#[tokio::test]
async fn retranscription_queue_real_segment_loop_releases_for_live_and_continues_at_the_next_sample(
) {
    use super::super::common::acquire_engine_lifecycle_lock;
    use queue::Status;
    use tokio::time::{timeout, Duration};
    let _test = LIVE_TEST.lock().await;
    let first = "controlled-asr-first";
    let second = "controlled-asr-second";
    for id in [first, second] {
        QUEUE
            .add(id.into(), id.into(), id.into(), Kind::Manual)
            .unwrap();
    }
    // Exercise the actual segment iterator, blocking calls and leases. Only
    // the model loader and its opaque single-segment inference are controlled.
    timeout(Duration::from_secs(8), async {
        let (mut log, worker) = controlled_asr(first, None);
        let (mut later, next) = controlled_asr(second, None);
        assert!(matches!(log.recv().await, Some(Call::Load)));
        let Some(Call::Infer(1, done)) = log.recv().await else {
            panic!("first segment missing")
        };
        let live = QUEUE.reserve_recording();
        let engine = acquire_engine_lifecycle_lock();
        tokio::pin!(engine);
        tokio::select! {
            biased;
            _ = &mut engine => panic!("Start raced inference"),
            _ = std::future::ready(()) => {}
        }
        done.send(true).unwrap();
        let guard = engine.await;
        // The lock becomes available only after native unload.
        assert!(matches!(log.try_recv(), Ok(Call::Unload)));
        let mut changes = QUEUE.subscribe();
        while !QUEUE
            .snapshot()
            .jobs
            .iter()
            .any(|j| j.id == first && j.status == Status::WaitingForRecording)
        {
            changes.changed().await.unwrap();
        }
        drop(guard); // live Start returns; the recording still owns priority
        assert!(log.try_recv().is_err() && later.try_recv().is_err());
        QUEUE.control(first, Action::Pause).unwrap();
        drop(live);
        assert!(matches!(later.recv().await, Some(Call::Load)));
        let Some(Call::Infer(1, done)) = later.recv().await else {
            panic!("next meeting missing")
        };
        QUEUE.control(first, Action::Resume).unwrap();
        assert!(log.try_recv().is_err());
        done.send(false).unwrap();
        assert!(next.await.unwrap().is_err());
        assert!(matches!(later.recv().await, Some(Call::Unload)));
        assert!(matches!(log.recv().await, Some(Call::Load)));
        for expected in [2, 3] {
            let Some(Call::Infer(index, done)) = log.recv().await else {
                panic!("missing segment")
            };
            assert_eq!(index, expected);
            done.send(true).unwrap();
        }
        let rows = worker.await.unwrap().unwrap();
        assert!(matches!(log.recv().await, Some(Call::Unload)));
        assert!(log.recv().await.is_none());
        assert_eq!(
            rows.iter()
                .map(|s| (s.text.as_str(), s.audio_start_time, s.speaker.as_deref(), s.capture_source))
                .collect::<Vec<_>>(),
            [
                ("segment 1", Some(1.0), Some("You"), Some(CaptureSource::Mic)),
                ("segment 2", Some(2.0), Some("Guest"), Some(CaptureSource::System)),
                ("segment 3", Some(3.0), Some("Guest"), Some(CaptureSource::System))
            ]
        );
        let snapshot = QUEUE.snapshot();
        let failure = snapshot.jobs.iter().find(|job| job.id == second).unwrap();
        assert_eq!(failure.status, Status::Failed);
        assert!(failure.message.contains("controlled inference error"));
        assert!(!failure.transcript_saved);
        for id in [first, second] {
            QUEUE.control(id, Action::Dismiss).unwrap();
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn retranscription_queue_live_during_model_load_and_cancel_during_last_inference() {
    use queue::Status;
    use tokio::time::{timeout, Duration};
    let _test = LIVE_TEST.lock().await;
    let id = "controlled-load";
    QUEUE
        .add(id.into(), id.into(), id.into(), Kind::Manual)
        .unwrap();
    timeout(Duration::from_secs(8), async {
        let (allow, gate) = std::sync::mpsc::channel();
        let (mut log, worker) = controlled_asr(id, Some(gate));
        assert!(matches!(log.recv().await, Some(Call::Load)));
        let live = QUEUE.reserve_recording();
        allow.send(()).unwrap();
        // Start wins during the load. No call can use the just-loaded model.
        assert!(matches!(log.recv().await, Some(Call::Unload)));
        let engine = super::super::common::acquire_engine_lifecycle_lock().await;
        assert!(log.try_recv().is_err());
        drop(engine);
        drop(live);
        assert!(matches!(log.recv().await, Some(Call::Load)));
        allow.send(()).unwrap();
        for expected in 1..=3 {
            let Some(Call::Infer(index, done)) = log.recv().await else {
                panic!("missing segment")
            };
            assert_eq!(index, expected);
            if index == 3 {
                QUEUE.control(id, Action::Cancel).unwrap();
                assert!(QUEUE.active(Some(id)));
                assert!(super::super::common::try_manual_stt_access().is_err());
            }
            done.send(true).unwrap();
        }
        assert!(worker.await.unwrap().is_err());
        assert!(matches!(log.recv().await, Some(Call::Unload)));
        assert!(log.recv().await.is_none());
        let job = QUEUE
            .snapshot()
            .jobs
            .into_iter()
            .find(|job| job.id == id)
            .unwrap();
        assert_eq!(job.status, Status::Cancelled);
        assert_eq!(job.commit_revision, 0);
        assert!(!job.transcript_saved);
        QUEUE.control(id, Action::Dismiss).unwrap();
        assert!(super::super::common::try_manual_stt_access().is_ok());
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn retranscription_queue_ffmpeg_pause_keeps_every_sample_and_cancel_reaps_the_converter() {
    use super::super::decoder::{decode_audio_file, ffmpeg_wav};
    use queue::Status;
    use tokio::time::{timeout, Duration};

    let _test = LIVE_TEST.lock().await;
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("fixture.wav");
    let status = std::process::Command::new(super::super::ffmpeg::find_ffmpeg_path().unwrap())
        .args([
            "-nostdin",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=16000:duration=6",
            "-c:a",
            "pcm_s16le",
        ])
        .arg(&input)
        .status()
        .unwrap();
    assert!(status.success());
    let original = decode_audio_file(&input).unwrap();

    for (id, cancel) in [("converter-resume", false), ("converter-cancel", true)] {
        QUEUE
            .add(id.into(), id.into(), id.into(), Kind::Manual)
            .unwrap();
        QUEUE.turn(id).await.unwrap();
        let source = input.clone();
        let mut changes = QUEUE.subscribe();
        let worker = tokio::task::spawn_blocking(move || {
            let check = Control::Job(id.into());
            let checks = std::cell::Cell::new(0);
            ffmpeg_wav(&source, true, true, || {
                checks.set(checks.get() + 1);
                // After the first pipe read, before enough bytes have been
                // transferred to produce a valid complete WAV.
                if checks.get() == 3 {
                    QUEUE.control(id, Action::Pause).unwrap();
                }
                check.blocking_checkpoint()
            })
        });
        timeout(Duration::from_secs(5), async {
            while !QUEUE
                .snapshot()
                .jobs
                .iter()
                .any(|job| job.id == id && job.status == Status::Paused)
            {
                changes.changed().await.unwrap();
            }
        })
        .await
        .unwrap();
        assert!(!worker.is_finished());
        QUEUE
            .control(
                id,
                if cancel {
                    Action::Cancel
                } else {
                    Action::Resume
                },
            )
            .unwrap();
        let result = timeout(Duration::from_secs(5), worker)
            .await
            .unwrap()
            .unwrap();
        if cancel {
            assert!(result.unwrap_err().to_string().contains("cancelled"));
        } else {
            let file = result.unwrap();
            let decoded = decode_audio_file(&file).unwrap();
            assert_eq!(decoded.sample_rate, original.sample_rate);
            assert_eq!(decoded.samples, original.samples);
            let path = file.to_path_buf();
            drop(file);
            assert!(!path.exists());
        }
        QUEUE.finish(id, Ok(()));
        QUEUE.control(id, Action::Dismiss).unwrap();
    }
    // Neither converter keeps the source open on Windows.
    std::fs::remove_file(input).unwrap();
}

#[tokio::test]
async fn retranscription_queue_running_speaker_pass_parks_without_owning_any_locks() {
    use queue::Status;
    use tokio::time::{timeout, Duration};
    let _test = LIVE_TEST.lock().await;
    let id = "controlled-speaker-job";
    QUEUE
        .add(id.into(), id.into(), id.into(), Kind::SpeakersOnly)
        .unwrap();
    QUEUE.turn(id).await.unwrap();
    let (started, entered) = tokio::sync::oneshot::channel();
    let (step, ready) = std::sync::mpsc::channel();
    let worker = tokio::task::spawn_blocking(move || {
        speakers::run(Some(id.into()), || {
            let mut turns = vec![1];
            started.send(()).unwrap();
            ready.recv_timeout(Duration::from_secs(5))?;
            speakers::checkpoint()?;
            let _inference = speakers::inference()?;
            turns.push(2);
            Ok(turns)
        })
    });
    entered.await.unwrap();
    assert!(crate::diarization::try_operation_guard().is_err());
    let live = QUEUE.reserve_recording();
    let mut changes = QUEUE.subscribe();
    step.send(()).unwrap();
    timeout(Duration::from_secs(3), async {
        while !QUEUE
            .snapshot()
            .jobs
            .iter()
            .any(|job| job.id == id && job.status == Status::WaitingForRecording)
        {
            changes.changed().await.unwrap();
        }
    })
    .await
    .unwrap();
    let operation = crate::diarization::try_operation_guard().unwrap();
    let engine = super::super::common::acquire_engine_lifecycle_lock().await;
    assert!(!worker.is_finished());
    QUEUE.control(id, Action::Pause).unwrap();
    drop(live);
    assert!(!worker.is_finished());
    drop(engine);
    drop(operation);
    assert!(super::super::common::try_model_removal().is_err());
    QUEUE.control(id, Action::Resume).unwrap();
    assert_eq!(
        timeout(Duration::from_secs(3), worker)
            .await
            .unwrap()
            .unwrap()
            .unwrap(),
        [1, 2]
    );
    QUEUE.finish(id, Ok(()));
    QUEUE.control(id, Action::Dismiss).unwrap();
    assert!(speakers::inference().unwrap().is_none());
}

#[tokio::test]
async fn retranscription_queue_cancel_drops_an_asr_lock_waiter_while_import_or_live_owns_the_model()
{
    use tokio::time::{timeout, Duration};
    let _test = LIVE_TEST.lock().await;
    let id = "controlled-asr-job";
    QUEUE
        .add(id.into(), id.into(), id.into(), Kind::Manual)
        .unwrap();
    QUEUE.turn(id).await.unwrap();
    let engine = super::super::common::acquire_engine_lifecycle_lock().await;
    let mut batch = Batch::new(Control::Job(id.into()), false, "unavailable".into());
    let waiter = batch.checkpoint();
    tokio::pin!(waiter);
    tokio::select! {
        biased;
        _ = &mut waiter => panic!("model lock held by import"),
        _ = std::future::ready(()) => {}
    }
    let live = QUEUE.reserve_recording();
    QUEUE.control(id, Action::Cancel).unwrap();
    assert!(timeout(Duration::from_secs(1), waiter)
        .await
        .unwrap()
        .is_err());
    QUEUE.finish(id, Ok(()));
    assert_eq!(
        QUEUE
            .snapshot()
            .jobs
            .iter()
            .find(|job| job.id == id)
            .unwrap()
            .status,
        queue::Status::Cancelled
    );
    QUEUE.control(id, Action::Dismiss).unwrap();
    drop(engine);
    drop(live);
}

#[test]
fn retranscription_repairs_duration_and_preserves_metadata() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("metadata.json");
    std::fs::write(
        &path,
        serde_json::to_vec(&serde_json::json!({
            "meeting_id":"original", "duration_seconds":2.5,
            "audio_file":"voice.m4a", "summary_language":"fr",
            "detected_summary_language":"en", "custom_field":"keep"
        }))
        .unwrap(),
    )
    .unwrap();
    write_retranscription_metadata(dir.path(), "ignored", 5.16, "voice.m4a", test_recording_start()).unwrap();
    let result: serde_json::Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    assert_eq!(result["duration_seconds"], 5.16);
    assert_eq!(result["meeting_id"], "original");
    assert_eq!(result["summary_language"], "fr");
    assert_eq!(result["custom_field"], "keep");
    assert!(result.get("detected_summary_language").is_none());
}

#[test]
fn retranscription_queue_publication_preserves_concurrent_language_choice() {
    use crate::summary::metadata::write_summary_language_to_metadata;
    let directory = tempfile::tempdir().unwrap();
    let folder = directory.path();
    let metadata = folder.join("metadata.json");
    std::fs::write(
        &metadata,
        br#"{"custom":1,"detected_summary_language":"de"}"#,
    )
    .unwrap();
    std::thread::scope(|scope| {
        scope.spawn(|| write_summary_language_to_metadata(folder, Some("fr")).unwrap());
        scope.spawn(|| write_retranscription_metadata(folder, "m", 15.5, "audio.mp4", test_recording_start()).unwrap());
    });
    let value: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&metadata).unwrap()).unwrap();
    assert_eq!(value["summary_language"], "fr");
    assert_eq!(value["duration_seconds"], 15.5);
    assert_eq!(value["custom"], 1);
    assert!(value.get("detected_summary_language").is_none());
    std::fs::write(&metadata, "[]").unwrap();
    assert!(write_retranscription_metadata(folder, "m", 5.0, "audio.mp4", test_recording_start()).is_err());
    assert_eq!(std::fs::read_to_string(&metadata).unwrap(), "[]");
}

fn test_recording_start() -> DateTime<Utc> {
    DateTime::parse_from_rfc3339("2026-08-30T12:00:00Z")
        .unwrap()
        .with_timezone(&Utc)
}

#[test]
fn test_create_transcript_segments_empty() {
    let segments = create_transcript_segments(&[], test_recording_start()).unwrap();
    assert!(segments.is_empty());
}

#[test]
fn test_create_transcript_segments_single() {
    let transcripts = vec![("Hello world".to_string(), 0.0, 1500.0)];
    let segments = create_transcript_segments(&transcripts, test_recording_start()).unwrap();
    assert_eq!(segments.len(), 1);
    assert_eq!(segments[0].text, "Hello world");
    assert_eq!(segments[0].audio_start_time, Some(0.0));
    assert_eq!(segments[0].audio_end_time, Some(1.5));
    assert_eq!(segments[0].duration, Some(1.5));
    assert_eq!(segments[0].timestamp, "2026-08-30T12:00:00.000Z");
}

#[test]
fn test_create_transcript_segments_multiple() {
    let transcripts = vec![
        ("First segment".to_string(), 0.0, 2000.0),
        ("Second segment".to_string(), 3000.0, 5000.0),
        ("Third segment".to_string(), 6500.0, 8000.0),
    ];
    let segments = create_transcript_segments(&transcripts, test_recording_start()).unwrap();
    assert_eq!(segments.len(), 3);
    for (segment, (text, start, end)) in segments.iter().zip(transcripts) {
        assert_eq!(segment.text, text);
        assert_eq!(segment.audio_start_time, Some(start / 1000.0));
        assert_eq!(segment.audio_end_time, Some(end / 1000.0));
        assert_eq!(segment.duration, Some((end - start) / 1000.0));
    }
    assert_eq!(segments[2].timestamp, "2026-08-30T12:00:06.500Z");
}

#[test]
fn test_create_transcript_segments_trims_whitespace() {
    let transcripts = vec![("  Hello with spaces  ".to_string(), 0.0, 1000.0)];
    let segments = create_transcript_segments(&transcripts, test_recording_start()).unwrap();
    assert_eq!(segments.len(), 1);
    assert_eq!(segments[0].text, "Hello with spaces");
}

#[test]
fn test_create_transcript_segments_generates_unique_ids() {
    let transcripts = vec![
        ("Segment one".to_string(), 0.0, 1000.0),
        ("Segment two".to_string(), 1000.0, 2000.0),
    ];
    let segments = create_transcript_segments(&transcripts, test_recording_start()).unwrap();
    assert_eq!(segments.len(), 2);
    assert_ne!(segments[0].id, segments[1].id);
    assert!(segments.iter().all(|row| row.id.starts_with("transcript-")));
}

#[test]
fn test_vad_redemption_time_constant() {
    assert_eq!(VAD_REDEMPTION_TIME_MS, 2000);
}

#[test]
fn test_find_audio_file_common_candidates() {
    let dir = tempfile::tempdir().unwrap();
    assert!(RecordingAudio::in_folder(dir.path()).is_err());
    std::fs::write(dir.path().join("audio.mp4"), b"fake").unwrap();
    let recording = RecordingAudio::in_folder(dir.path()).unwrap();
    assert_eq!(recording.playback().unwrap().file_name().unwrap(), "audio.mp4");
}

#[test]
fn dual_track_sources_preserve_deterministic_speaker_hints() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("mic.mp4"), b"mic").unwrap();
    std::fs::write(dir.path().join("system.mp4"), b"system").unwrap();
    let sources = retranscription_sources(RecordingAudio::in_folder(dir.path()).unwrap());
    assert_eq!(sources.len(), 2);
    assert_eq!(sources[0].capture_source, Some(CaptureSource::Mic));
    assert_eq!(sources[1].capture_source, Some(CaptureSource::System));
}

#[test]
fn mixed_source_has_no_speaker_hint() {
    let dir = tempfile::tempdir().unwrap();
    let fallback = dir.path().join("audio.mp4");
    std::fs::write(&fallback, b"mix").unwrap();
    let sources = retranscription_sources(RecordingAudio::in_folder(dir.path()).unwrap());
    assert_eq!(sources.len(), 1);
    assert_eq!(sources[0].capture_source, None);
}

#[test]
fn source_hints_stay_aligned_with_successful_transcripts() {
    let transcripts = vec![
        AcceptedTurn { text: "Hello one two three".into(), start_ms: 14_970.0, end_ms: 18_880.0, capture_source: Some(CaptureSource::Mic) },
        AcceptedTurn { text: "Remote speech".into(), start_ms: 16_770.0, end_ms: 26_980.0, capture_source: Some(CaptureSource::System) },
    ];
    let segments = create_source_labeled_segments(
        &transcripts,
        test_recording_start(),
    )
    .unwrap();
    assert_eq!(segments[0].speaker.as_deref(), Some("You"));
    assert_eq!(segments[1].speaker.as_deref(), Some("Guest"));
    assert_eq!(segments[0].audio_start_time, Some(14.97));
    assert_eq!(segments[0].timestamp, "2026-08-30T12:00:14.970Z");
    assert_eq!(segments[0].capture_source, Some(CaptureSource::Mic));
    assert_eq!(segments[1].capture_source, Some(CaptureSource::System));
}

#[test]
fn retained_tracks_are_transcribed_separately() {
    let dir = tempfile::tempdir().unwrap();
    let fallback = dir.path().join("audio.mp4");
    std::fs::write(&fallback, b"mixed").unwrap();
    std::fs::write(dir.path().join("mic.mp4"), b"mic").unwrap();
    std::fs::write(dir.path().join("system.mp4"), b"system").unwrap();
    let sources = retranscription_sources(RecordingAudio::in_folder(dir.path()).unwrap());
    assert_eq!(sources.len(), 2);
    assert_eq!(sources[0].label, "microphone");
    assert_eq!(sources[0].positive_threshold, 0.20);
    assert_eq!(sources[0].negative_threshold, 0.10);
    assert_eq!(sources[1].label, "system audio");
}

#[test]
fn old_recordings_fall_back_to_mixed_audio() {
    let dir = tempfile::tempdir().unwrap();
    let fallback = dir.path().join("audio.mp4");
    std::fs::write(&fallback, b"mixed").unwrap();
    let sources = retranscription_sources(RecordingAudio::in_folder(dir.path()).unwrap());
    assert_eq!(sources.len(), 1);
    assert_eq!(sources[0].label, "mixed audio");
    assert_eq!(sources[0].path, fallback);
}

#[test]
fn incomplete_retained_tracks_fall_back_to_mixed_audio() {
    let dir = tempfile::tempdir().unwrap();
    let fallback = dir.path().join("audio.mp4");
    std::fs::write(&fallback, b"mixed").unwrap();
    std::fs::write(dir.path().join("mic.mp4"), b"mic").unwrap();
    let sources = retranscription_sources(RecordingAudio::in_folder(dir.path()).unwrap());
    assert_eq!(sources.len(), 1);
    assert_eq!(sources[0].label, "mixed audio");
    assert_eq!(sources[0].path, fallback);
}

#[test]
fn test_find_audio_file_non_mp4_extensions() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("audio.wav"), b"fake").unwrap();
    let recording = RecordingAudio::in_folder(dir.path()).unwrap();
    assert_eq!(recording.playback().unwrap().file_name().unwrap(), "audio.wav");
}

#[test]
fn test_find_audio_file_fallback_scan() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("my_recording.flac"), b"fake").unwrap();
    std::fs::write(dir.path().join("notes.txt"), b"text").unwrap();
    let recording = RecordingAudio::in_folder(dir.path()).unwrap();
    assert_eq!(recording.playback().unwrap().file_name().unwrap(), "my_recording.flac");
}

#[test]
fn retranscription_queue_never_replaces_a_meeting_from_a_lone_source_or_staging_file() {
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path();
    std::fs::write(folder.join(".audio-in-progress.mp4"), b"partial").unwrap();
    std::fs::write(folder.join("system.mp4"), b"system").unwrap();
    assert!(RecordingAudio::in_folder(folder).is_err());
    std::fs::write(folder.join("mic.mp4"), b"mic").unwrap();
    assert_eq!(retranscription_sources(RecordingAudio::in_folder(folder).unwrap()).len(), 2);
    std::fs::remove_file(folder.join("system.mp4")).unwrap();
    assert!(RecordingAudio::in_folder(folder).is_err());
    std::fs::write(folder.join("legacy.wav"), b"mixed").unwrap();
    assert_eq!(RecordingAudio::in_folder(folder).unwrap().playback(), Some(folder.join("legacy.wav").as_path()));
    std::fs::write(folder.join("legacy-two.wav"), b"other").unwrap();
    assert!(RecordingAudio::in_folder(folder).is_err());
}

#[test]
fn test_find_audio_file_priority_order() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("audio.m4a"), b"fake").unwrap();
    std::fs::write(dir.path().join("audio.mp4"), b"fake").unwrap();
    let recording = RecordingAudio::in_folder(dir.path()).unwrap();
    assert_eq!(recording.playback().unwrap().file_name().unwrap(), "audio.mp4");
}

#[test]
fn test_find_audio_file_empty_folder() {
    let dir = tempfile::tempdir().unwrap();
    let result = RecordingAudio::in_folder(dir.path());
    assert!(result
        .unwrap_err()
        .to_string()
        .contains("No audio file found"));
}

#[test]
fn test_find_audio_file_nonexistent_folder() {
    assert!(RecordingAudio::in_folder(Path::new("/nonexistent/path/12345")).is_err());
}

#[test]
fn test_audio_extensions_constant() {
    for extension in [
        "mp4", "m4a", "wav", "mp3", "flac", "ogg", "aac", "mkv", "webm", "wma",
    ] {
        assert!(AUDIO_EXTENSIONS.contains(&extension));
    }
    assert!(!AUDIO_EXTENSIONS.contains(&"txt"));
    assert!(!AUDIO_EXTENSIONS.contains(&"pdf"));
}
