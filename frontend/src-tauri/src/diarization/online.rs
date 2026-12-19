//! Online (streaming) speaker diarization for live transcription.
//!
//! The offline pipeline in this module's parent sees the whole recording and can
//! cluster globally. During a live meeting we instead get one VAD speech segment
//! at a time and must label it immediately, so this keeps a running set of
//! speaker centroids: each incoming segment is embedded, compared against the
//! speakers seen so far, and either assigned to the closest one (updating its
//! centroid) or promoted to a new speaker.
//!
//! Online assignment is necessarily less accurate than the offline pass — it has
//! no view of the future and cannot revise past decisions. The "Speakers" action
//! on a finished meeting re-runs the full offline pipeline and supersedes these
//! labels.

use anyhow::{anyhow, Result};
use std::sync::Mutex;

use super::models::DiarizationModels;
use super::voice_profiles::MatchedProfile;
use crate::audio::capture_source::CaptureSource;

/// Shortest segment worth embedding. Anything briefer is dominated by onset
/// artefacts and produces an unreliable speaker vector.
const MIN_SEGMENT_SAMPLES: usize = 16_000; // 1.0 s at 16 kHz

/// Cosine distance beyond which a segment is considered a new speaker.
///
/// Lower = easier to split voices (better distinction between remote people).
/// Higher = more merging (fewer false "Speaker N"s). Dual-path STT already
/// pins the local mic as "You", so we can afford a lower threshold on the
/// system/remote path without mislabeling the user.
const ONLINE_THRESHOLD_SYSTEM: f32 = 0.38;
/// Keep a slightly looser merge on the mic path. The offline voiceprint is
/// enrolled separately, from the recorded microphone file.
const ONLINE_THRESHOLD_MIC: f32 = 0.50;

/// Upper bound on live speakers, so pathological audio can't spawn dozens.
const MAX_LIVE_SPEAKERS: usize = 12;

struct OnlineDiarizer {
    models: DiarizationModels,
    centroids: Vec<Centroid>,
    profiles: Vec<super::voice_profiles::VoiceProfile>,
}

struct Centroid {
    source: CaptureSource,
    mean: Vec<f32>,
    count: f32,
}

/// Keep the existing session-wide speaker bound. Even at capacity an echo or
/// a first short reply must never borrow a centroid from the other track.
fn assign_embedding(
    centroids: &mut Vec<Centroid>,
    source: CaptureSource,
    embedding: Vec<f32>,
) -> Option<usize> {
    let energy: f32 = embedding.iter().map(|v| v * v).sum();
    if !energy.is_finite() || energy <= 1e-8 {
        return None;
    }
    let threshold = match source {
        CaptureSource::Mic => ONLINE_THRESHOLD_MIC,
        CaptureSource::System => ONLINE_THRESHOLD_SYSTEM,
    };
    let mut best = None;
    let mut best_sim = f32::NEG_INFINITY;
    for (index, centroid) in centroids.iter().enumerate() {
        if centroid.source != source || centroid.mean.len() != embedding.len() {
            continue;
        }
        let sim: f32 = embedding.iter().zip(&centroid.mean).map(|(a, b)| a * b).sum();
        if sim > best_sim {
            best_sim = sim;
            best = Some(index);
        } else if sim == best_sim {
            best = None;
        }
    }
    if 1.0 - best_sim > threshold {
        if centroids.len() >= MAX_LIVE_SPEAKERS {
            return None;
        }
        centroids.push(Centroid { source, mean: embedding, count: 1.0 });
        return Some(centroids.len() - 1);
    }
    let index = best?;
    let centroid = &mut centroids[index];
    centroid.count += 1.0;
    for (c, e) in centroid.mean.iter_mut().zip(&embedding) {
        *c += (e - *c) / centroid.count;
    }
    let norm = centroid.mean.iter().map(|v| v * v).sum::<f32>().sqrt();
    if norm > 1e-8 {
        for v in &mut centroid.mean {
            *v /= norm;
        }
    }
    Some(index)
}

static ONLINE: Mutex<Option<OnlineDiarizer>> = Mutex::new(None);

/// Whether live speaker identification is currently active.
pub fn is_active() -> bool {
    super::live_nemotron::active() || ONLINE.lock().map(|g| g.is_some()).unwrap_or(false)
}

/// Begin a live session with the selected engine, fixed for this recording.
/// Nemotron receives continuous system audio from the pipeline; Pyannote uses
/// the existing per-turn embedding path. Neither silently switches engines.
///
/// Safe to call when models are absent — it simply reports failure and the
/// caller falls back to capture-source labels.
pub fn start<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> Result<()> {
    stop();
    if super::get_active_engine() == "nemotron" {
        super::live_nemotron::start(app)?;
        if let Err(error) = super::voice_profiles::start_live_matcher() {
            log::warn!("Named voice matching unavailable for this Nemotron session: {error}");
        }
        return Ok(());
    }
    if !super::pyannote_models_available() {
        return Err(anyhow!("diarization models not installed"));
    }
    let models = DiarizationModels::load(&super::diarization_model_dir())?;
    let mut guard = ONLINE
        .lock()
        .map_err(|_| anyhow!("online diarizer lock poisoned"))?;
    // A local voiceprint can only seed a microphone centroid.
    let enrolled = super::voiceprint::load()
        .map(|v| v.embedding)
        .filter(|e| !e.is_empty());
    let has_enrolled = enrolled.is_some();
    let profiles = match super::voice_profiles::load_for_matching() {
        Ok(profiles) => profiles,
        Err(error) => {
            log::warn!("Named voice profiles unavailable for this meeting: {error}");
            Vec::new()
        }
    };
    *guard = Some(OnlineDiarizer {
        models,
        centroids: enrolled.into_iter().map(|mean| Centroid {
            source: CaptureSource::Mic, mean, count: 4.0,
        }).collect(),
        profiles,
    });
    log::info!(
        "🧑‍🤝‍🧑 Live speaker identification started (voiceprint={})",
        has_enrolled
    );
    Ok(())
}

/// End the session and release the model.
pub fn stop() {
    super::live_nemotron::stop();
    super::voice_profiles::stop_live_matcher();
    if let Ok(mut guard) = ONLINE.lock() {
        if let Some(d) = guard.take() {
            log::info!(
                "🧑‍🤝‍🧑 Live speaker identification stopped ({} speakers seen)",
                d.centroids.len()
            );
        }
    }
}

/// Outcome of labelling one live speech segment.
pub struct LiveSpeaker {
    /// Speaker index (0-based) within this recording session.
    pub index: usize,
    /// The recording's microphone path, independent of the cluster index.
    pub is_user: bool,
    pub profile: Option<MatchedProfile>,
}

/// Keep the original track authoritative even if a model returns a result
/// from a different path. A display string alone carries no profile identity.
pub(crate) fn display_fields(
    source: CaptureSource,
    speaker: Option<LiveSpeaker>,
) -> (String, Option<String>) {
    if let (CaptureSource::System, Some(s)) = (source, speaker) {
        if !s.is_user {
            return match s.profile {
                Some(profile) => (profile.name, Some(profile.person_id)),
                None => (format!("Speaker {}", s.index + 1), None),
            };
        }
    }
    (source.default_label().to_owned(), None)
}

/// Assign a 16 kHz mono speech segment to a live speaker.
///
/// A short fragment or failed embedding supplies no reliable match. The
/// caller retains its source label, including for the first remote reply.
pub fn assign_speaker(samples: &[f32], source: CaptureSource) -> Option<LiveSpeaker> {
    if samples.len() < MIN_SEGMENT_SAMPLES {
        return None;
    }
    let mut guard = ONLINE.lock().ok()?;
    let d = guard.as_mut()?;
    let embedding = match d.models.embed(samples) {
        Ok(e) => e,
        Err(e) => {
            log::debug!("Live diarization: embedding failed ({})", e);
            return None;
        }
    };
    // A centroid can remain close to an enrolled profile after a weak or
    // mistaken assignment. Require a clear comparison on this turn itself.
    let profile = if source == CaptureSource::System && (32_000..=240_000).contains(&samples.len()) {
        super::voice_profiles::best_match(&embedding, &d.profiles).map(MatchedProfile::from)
    } else {
        None
    };
    let index = assign_embedding(&mut d.centroids, source, embedding)?;
    Some(LiveSpeaker { index, is_user: source == CaptureSource::Mic, profile })
}

#[cfg(test)]
mod tests {
    use super::*;
    use CaptureSource::{Mic, System};

    #[test]
    fn live_assignment_keeps_matched_contact_evidence_on_system_audio_only() {
        let matched = |is_user| Some(LiveSpeaker {
            index: 0, is_user,
            profile: Some(MatchedProfile { name: "Dana".into(), person_id: "p1".into() }),
        });
        assert_eq!(display_fields(Mic, matched(false)), ("You".into(), None));
        assert_eq!(display_fields(System, matched(true)), ("Guest".into(), None));
        assert_eq!(display_fields(System, matched(false)), ("Dana".into(), Some("p1".into())));
        assert_eq!(display_fields(System, assign_speaker(&[], System)), ("Guest".into(), None));
        assert_eq!(display_fields(System, Some(LiveSpeaker { index: 0, is_user: false, profile: None })),
            ("Speaker 1".into(), None));
        let mut centroids = vec![];
        for invalid in [vec![], vec![f32::NAN], vec![0., 0.]] {
            assert_eq!(assign_embedding(&mut centroids, System, invalid), None);
        }
        assert!(centroids.is_empty());
    }

    #[test]
    fn live_centroids_never_mix_tracks_even_for_the_same_embedding() {
        for (first, second) in [(Mic, System), (System, Mic)] {
            let mut centroids = Vec::new();
            let voice = vec![1.0, 0.0];
            assert_eq!(assign_embedding(&mut centroids, first, voice.clone()), Some(0));
            assert_eq!(assign_embedding(&mut centroids, second, voice.clone()), Some(1));
            assert_eq!(assign_embedding(&mut centroids, second, vec![0.8, 0.6]), Some(1));
            assert_eq!(centroids[0].mean, voice);
            assert_eq!(centroids[0].count, 1.0);
            assert_eq!(centroids[1].count, 2.0);
        }
    }

    #[test]
    fn live_centroids_reject_ties_and_never_force_an_other_track_match_at_capacity() {
        let mut centroids = Vec::new();
        for i in 0..MAX_LIVE_SPEAKERS {
            let mut axis = vec![0.0; MAX_LIVE_SPEAKERS];
            axis[i] = 1.0;
            assert_eq!(assign_embedding(&mut centroids, Mic, axis), Some(i));
        }
        let mut equidistant = vec![0.0; MAX_LIVE_SPEAKERS];
        equidistant[..2].fill(std::f32::consts::FRAC_1_SQRT_2);
        assert_eq!(assign_embedding(&mut centroids, Mic, equidistant.clone()), None);
        assert_eq!(assign_embedding(&mut centroids, System, equidistant), None);
        assert_eq!(centroids.len(), MAX_LIVE_SPEAKERS);
        assert!(centroids.iter().all(|c| c.count == 1.0));
    }
}
