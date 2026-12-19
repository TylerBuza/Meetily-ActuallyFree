//! Opt-in WeSpeaker voice profiles for named people. A profile is enrolled only
//! from user-labeled, non-overlapping system-track turns; anonymous diarization
//! channel numbers are never treated as durable identities.
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::sync::Mutex;
use std::collections::HashMap;
use sqlx::SqlitePool;

use super::models::DiarizationModels;
use crate::audio::capture_source::CaptureSource;
use crate::database::repositories::transcript::{speaker_turns, SpeakerTurn};

const MODEL: &str = "wespeaker-resnet34-LM/lda-128";
const MATCH_THRESHOLD: f32 = 0.80;
const MATCH_MARGIN: f32 = 0.08;
const MAX_PROFILES: usize = 50;
/// Clear turns learned from one meeting, spread across it.
const LEARN_TURNS: usize = 20;
/// Turns compared per voice when matching during diarization.
const MATCH_TURNS: usize = 8;
/// Meetings a voice is learned from; the oldest share drops off first.
const MAX_SOURCES: usize = 12;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct VoiceProfile {
    pub person_id: String,
    pub name: String,
    pub embedding: Vec<f32>,
    pub samples: u32,
    pub model: String,
    /// Each meeting's share of the voice, so learning from a meeting again
    /// replaces its share instead of counting it twice. A profile saved before
    /// shares were kept has none, and counts as one earlier share.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sources: Vec<VoiceSource>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct VoiceSource {
    /// Empty for the share of a profile saved before shares were kept.
    pub meeting_id: String,
    /// Sum of the meeting's turn embeddings.
    pub sum: Vec<f32>,
    pub turns: u32,
}

#[derive(Clone, Debug, Serialize)]
pub struct VoiceProfileInfo {
    pub person_id: String,
    pub name: String,
    pub samples: u32,
    /// Meetings the voice was learned from.
    pub meetings: u32,
}

impl VoiceProfile {
    fn info(&self) -> VoiceProfileInfo {
        VoiceProfileInfo {
            person_id: self.person_id.clone(),
            name: self.name.clone(),
            samples: self.samples,
            meetings: self.sources.len().max(1) as u32,
        }
    }

    /// The meeting shares the voice was built from.
    fn shares(&self) -> Vec<VoiceSource> {
        if !self.sources.is_empty() {
            return self.sources.clone();
        }
        vec![VoiceSource {
            meeting_id: String::new(),
            sum: self.embedding.iter().map(|value| value * self.samples as f32).collect(),
            turns: self.samples,
        }]
    }
}

/// Up to `count` items, evenly spaced from first to last, so a long meeting
/// is learned from all of it rather than its opening minutes.
fn spread<T: Copy>(items: &[T], count: usize) -> Vec<T> {
    if items.len() <= count {
        return items.to_vec();
    }
    (0..count).map(|index| items[index * items.len() / count]).collect()
}

fn share_of(meeting_id: &str, vectors: &[Vec<f32>]) -> VoiceSource {
    let mut sum = vec![0.0f32; 128];
    for vector in vectors {
        for (target, value) in sum.iter_mut().zip(vector) { *target += *value; }
    }
    VoiceSource { meeting_id: meeting_id.to_string(), sum, turns: vectors.len() as u32 }
}

/// Adds shares to a voice's earlier ones. A meeting learned again replaces
/// its earlier share; past `MAX_SOURCES`, the oldest shares drop off.
fn merge_shares(mut earlier: Vec<VoiceSource>, added: Vec<VoiceSource>) -> Vec<VoiceSource> {
    for share in added {
        if !share.meeting_id.is_empty() {
            earlier.retain(|existing| existing.meeting_id != share.meeting_id);
        }
        earlier.push(share);
    }
    if earlier.len() > MAX_SOURCES {
        let extra = earlier.len() - MAX_SOURCES;
        earlier.drain(..extra);
    }
    earlier
}

/// A voice is the direction of the mean of every turn it was learned from.
fn build_profile(person_id: String, name: String, sources: Vec<VoiceSource>) -> Result<VoiceProfile> {
    let turns: u32 = sources.iter().map(|source| source.turns).sum();
    if turns < 2 {
        bail!("{name} needs at least two clear turns of 2 to 15 seconds, with nobody talking over them.");
    }
    let mut embedding = vec![0.0f32; 128];
    for source in sources.iter().filter(|source| source.sum.len() == 128) {
        for (target, value) in embedding.iter_mut().zip(&source.sum) { *target += *value; }
    }
    let norm = embedding.iter().map(|value| value * value).sum::<f32>().sqrt();
    if norm <= 1e-6 { bail!("Voice embedding is empty"); }
    for value in &mut embedding { *value /= norm; }
    Ok(VoiceProfile { person_id, name, embedding, samples: turns, model: MODEL.into(), sources })
}

fn path() -> PathBuf {
    crate::paths::install_data_root().join("voice_profiles.json")
}

fn enabled_path() -> PathBuf {
    crate::paths::install_data_root().join("voice_profiles_enabled.txt")
}

static ENABLED: OnceLock<AtomicBool> = OnceLock::new();
static PROFILE_WRITE: Mutex<()> = Mutex::new(());
static LIVE_MATCHER: Mutex<Option<LiveMatcher>> = Mutex::new(None);

struct LiveMatcher {
    models: DiarizationModels,
    profiles: Vec<VoiceProfile>,
}

/// Identity matching supplements Nemotron's meeting-local channels; it does not
/// run a second diarization engine or infer a name from the channel number.
pub fn start_live_matcher() -> Result<()> {
    let mut guard = LIVE_MATCHER.lock().map_err(|_| anyhow::anyhow!("Live profile lock poisoned"))?;
    *guard = None;
    let profiles = load_for_matching()?;
    if profiles.is_empty() { return Ok(()); }
    let models = DiarizationModels::load(&super::diarization_model_dir())?;
    *guard = Some(LiveMatcher { models, profiles });
    Ok(())
}

pub fn stop_live_matcher() {
    if let Ok(mut guard) = LIVE_MATCHER.lock() { *guard = None; }
}

/// A channel can be reused. Require evidence from this turn and never return
/// another turn's cached name on a short, uncertain or failed comparison.
pub fn match_live_nemotron_turn(samples: &[f32]) -> Option<MatchedProfile> {
    if !(32_000..=240_000).contains(&samples.len()) {
        return None;
    }
    let mut guard = LIVE_MATCHER.lock().ok()?;
    let matcher = guard.as_mut()?;
    let embedding = matcher.models.embed(samples).ok()?;
    best_match(&embedding, &matcher.profiles).map(MatchedProfile::from)
}

/// Carry the actual acoustic match through to the database. A display name
/// alone cannot identify the profile that was matched.
#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub struct MatchedProfile {
    pub person_id: String,
    pub name: String,
}

impl From<&VoiceProfile> for MatchedProfile {
    fn from(profile: &VoiceProfile) -> Self {
        Self { person_id: profile.person_id.clone(), name: profile.name.clone() }
    }
}

/// Compare clean, non-overlapping system-track turns for each diarized remote
/// channel. The caller keeps all unnamed channels and original timestamps.
pub fn match_offline_speakers(track: &Path, segments: &[super::DiarizationSegment]) -> Result<HashMap<usize, MatchedProfile>> {
    let profiles = load_for_matching()?;
    if profiles.is_empty() { return Ok(HashMap::new()); }
    let audio = crate::audio::retranscription::speakers::profile_audio(track)?;
    let mut models = DiarizationModels::load(&super::diarization_model_dir())?;
    let mut vectors: HashMap<usize, Vec<Vec<f32>>> = HashMap::new();
    for (speaker, range) in clean_match_windows(segments, audio.len()) {
        crate::audio::retranscription::speakers::checkpoint()?;
        let entries = vectors.entry(speaker).or_default();
        if entries.len() >= MATCH_TURNS { continue; }
        if let Ok(vector) = models.embed(&audio[range]) {
            if vector.len() == 128 { entries.push(vector); }
        }
    }
    let mut names = HashMap::new();
    for (speaker, samples) in vectors {
        if let Some(profile) = agreed_match(&samples, &profiles) {
            names.insert(speaker, MatchedProfile::from(profile));
        }
    }
    Ok(names)
}

/// Inputs are from the system file alone. Duplicated or padded model
/// intervals must not count the same audio twice as independent evidence.
fn clean_match_windows(
    segments: &[super::DiarizationSegment],
    samples: usize,
) -> Vec<(usize, std::ops::Range<usize>)> {
    let mut spans: Vec<_> = segments.iter().filter_map(|segment| {
        if !(segment.start >= 0.0 && segment.end.is_finite() && segment.end > segment.start) {
            return None;
        }
        let first = (f64::from(segment.start) * 16_000.0).round() as usize;
        let last = (f64::from(segment.end) * 16_000.0).round() as usize;
        (last > first).then_some((first, last, segment))
    }).collect();
    spans.sort_by_key(|&(first, _, _)| first);
    let mut windows = Vec::new();
    let mut through = 0;
    for (index, &(first, last, segment)) in spans.iter().enumerate() {
        // Short or explicitly overlapped speech can still contaminate a
        // neighbouring cut. Advance the prefix maximum for every interval.
        if first >= through
            && !spans.get(index + 1).is_some_and(|next| next.0 < last)
            && !segment.overlapped
            && last <= samples
            && (32_000..=240_000).contains(&(last - first))
        {
            windows.push((segment.speaker, first..last));
        }
        through = through.max(last);
    }
    windows
}

/// Averaging two different voices can produce a convincing match for a
/// third. Require the aggregate and at least two individual turns to agree,
/// with no clear match for a different contact on this channel.
fn agreed_match<'a>(samples: &[Vec<f32>], profiles: &'a [VoiceProfile]) -> Option<&'a VoiceProfile> {
    if samples.len() < 2 { return None; }
    let mut mean = vec![0.0f32; 128];
    for vector in samples {
        for (target, value) in mean.iter_mut().zip(vector) { *target += *value; }
    }
    let winner = best_match(&mean, profiles)?;
    let mut confirmations = 0;
    for vector in samples {
        if let Some(profile) = best_match(vector, profiles) {
            if profile.person_id != winner.person_id { return None; }
            confirmations += 1;
        }
    }
    (confirmations >= 2).then_some(winner)
}

fn enabled_flag() -> &'static AtomicBool {
    ENABLED.get_or_init(|| {
        let value = std::fs::read_to_string(enabled_path())
            .map(|text| text.trim() == "true")
            .unwrap_or(false);
        AtomicBool::new(value)
    })
}

pub fn enabled() -> bool {
    enabled_flag().load(Ordering::Relaxed)
}

#[tauri::command]
pub fn get_voice_profiles_enabled() -> bool {
    enabled()
}

#[tauri::command]
pub fn set_voice_profiles_enabled(value: bool) -> Result<(), String> {
    let file = enabled_path();
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    std::fs::write(file, if value { "true" } else { "false" })
        .map_err(|error| error.to_string())?;
    enabled_flag().store(value, Ordering::Relaxed);
    Ok(())
}

fn load() -> Result<Vec<VoiceProfile>> {
    let bytes = match std::fs::read(path()) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    serde_json::from_slice(&bytes).context("Voice profile data is invalid")
}

fn save(profiles: &[VoiceProfile]) -> Result<()> {
    let file = path();
    if let Some(parent) = file.parent() { std::fs::create_dir_all(parent)?; }
    let temp = file.with_extension("json.tmp");
    let backup = file.with_extension("json.bak");
    std::fs::write(&temp, serde_json::to_vec_pretty(profiles)?)?;
    if file.exists() {
        if backup.exists() { std::fs::remove_file(&backup)?; }
        std::fs::rename(&file, &backup)?;
    }
    if let Err(error) = std::fs::rename(&temp, &file) {
        if backup.exists() { let _ = std::fs::rename(&backup, &file); }
        return Err(error.into());
    }
    if backup.exists() { let _ = std::fs::remove_file(backup); }
    Ok(())
}

pub fn load_for_matching() -> Result<Vec<VoiceProfile>> {
    if !enabled() { return Ok(Vec::new()); }
    let _guard = PROFILE_WRITE.lock().map_err(|_| anyhow::anyhow!("Voice profile lock poisoned"))?;
    Ok(load()?.into_iter().filter(|profile| profile.model == MODEL && profile.embedding.len() == 128).collect())
}

fn similarity(a: &[f32], b: &[f32]) -> Option<f32> {
    if a.len() != 128 || b.len() != 128 { return None; }
    let dot = a.iter().zip(b).map(|(x, y)| x * y).sum::<f32>();
    let na = a.iter().map(|x| x * x).sum::<f32>().sqrt();
    let nb = b.iter().map(|x| x * x).sum::<f32>().sqrt();
    (na > 1e-6 && nb > 1e-6).then_some(dot / (na * nb))
}

pub fn best_match<'a>(embedding: &[f32], profiles: &'a [VoiceProfile]) -> Option<&'a VoiceProfile> {
    let mut ranked: Vec<(f32, &VoiceProfile)> = profiles.iter()
        .filter(|profile| !profile.person_id.trim().is_empty()
            && crate::database::repositories::person::is_person_name(&profile.name))
        .filter_map(|profile| similarity(embedding, &profile.embedding).map(|score| (score, profile)))
        .collect();
    ranked.sort_by(|a, b| b.0.total_cmp(&a.0));
    let (score, profile) = *ranked.first()?;
    let runner_up = ranked.get(1).map(|entry| entry.0).unwrap_or(-1.0);
    (score >= MATCH_THRESHOLD && score - runner_up >= MATCH_MARGIN).then_some(profile)
}

/// Why a voice could not be learned. `Unavailable` holds for every meeting
/// (the feature is off, the models are missing, the list is full), so there
/// is no point trying another one.
enum EnrollError {
    Unavailable(String),
    Meeting(String),
}

impl From<EnrollError> for String {
    fn from(error: EnrollError) -> Self {
        match error {
            EnrollError::Unavailable(message) | EnrollError::Meeting(message) => message,
        }
    }
}

/// Embeds up to `LEARN_TURNS` clean turns of one meeting's call audio.
fn embed_turns(track: &Path, turns: &[(f64, f64)]) -> Result<Vec<Vec<f32>>> {
    let audio = crate::audio::decoder::decode_audio_file(track)?.to_whisper_format();
    let mut models = DiarizationModels::load(&super::diarization_model_dir())?;
    let mut vectors = Vec::new();
    for &(start, end) in turns.iter().take(LEARN_TURNS) {
        let first = (start * 16_000.0) as usize;
        let last = (end * 16_000.0) as usize;
        if first >= last || last > audio.len() { continue; }
        if let Ok(vector) = models.embed(&audio[first..last]) {
            if vector.len() == 128 { vectors.push(vector); }
        }
    }
    Ok(vectors)
}

/// Only an explicit label on a known system turn can teach a remote voice.
/// A microphone rename doesn't make its interval eligible for cutting from
/// system.mp4. Other system or unclassified speech can contaminate the cut.
fn clear_system_turns(rows: &[SpeakerTurn], speaker: &str) -> Vec<(f64, f64)> {
    let mut clear = Vec::new();
    let mut through = 0.0_f64;
    let mut spans = rows.iter()
        .filter(|row| row.capture_source != Some(CaptureSource::Mic))
        .filter_map(|row| row.interval().map(|(start, end)| (row, start, end)))
        .peekable();
    // speaker_turns orders by start. The furthest earlier end and the next
    // start suffice even when there are nested intervals.
    while let Some((row, start, end)) = spans.next() {
        if start >= through
            && !spans.peek().is_some_and(|(_, next, _)| *next < end)
            && row.capture_source == Some(CaptureSource::System)
            && row.speaker_edited
            && row.speaker.as_deref() == Some(speaker)
            && (2.0..=15.0).contains(&(end - start))
        {
            clear.push((start, end));
        }
        through = through.max(end);
    }
    spread(&clear, LEARN_TURNS)
}

/// One meeting's share of a named speaker's voice, with the contact it
/// belongs to.
async fn meeting_share(
    pool: &SqlitePool,
    meeting_id: &str,
    speaker: &str,
) -> Result<(String, String, VoiceSource), EnrollError> {
    use EnrollError::{Meeting, Unavailable};
    let failed = |error: sqlx::Error| Meeting(error.to_string());
    if !enabled() {
        return Err(Unavailable("Turn on Voice profiles in Settings > Labs first.".into()));
    }
    if !super::pyannote_models_available() {
        return Err(Unavailable("Voice profiles need the speaker models. Download them in Settings > Transcription.".into()));
    }
    if !crate::database::repositories::person::is_person_name(speaker) {
        if speaker.trim().to_ascii_lowercase().starts_with("speaker ") {
            return Err(Meeting("Name this speaker before learning their voice.".into()));
        }
        return Err(Meeting("Only a named speaker on the call can have a voice profile.".into()));
    }
    let turns = {
        let mut conn = pool.acquire().await.map_err(failed)?;
        let rows = speaker_turns(&mut conn, meeting_id).await.map_err(failed)?;
        clear_system_turns(&rows, speaker)
    };
    if turns.is_empty() {
        return Err(Meeting(format!(
            "To learn {speaker}'s voice, name clear turns of 2 to 15 seconds from the separate call track. Older recordings may need retranscription first."
        )));
    }
    let mut identity: Option<(String, String)> = sqlx::query_as(
        "SELECT p.id, p.display_name FROM person_speakers ps JOIN people p ON p.id = ps.person_id \
         WHERE ps.meeting_id = ? AND ps.speaker_label = ?",
    ).bind(meeting_id).bind(speaker).fetch_optional(pool).await.map_err(failed)?;
    if identity.is_none() {
        // Older saves and names entered during live capture can have the name
        // on transcript rows without a durable person_speakers link.
        let saved: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM transcripts WHERE meeting_id = ? AND speaker = ?",
        ).bind(meeting_id).bind(speaker).fetch_one(pool).await.map_err(failed)?;
        if saved == 0 {
            return Err(Meeting("This named speaker is not in the saved transcript yet.".into()));
        }
        crate::database::repositories::person::PeopleRepository::rename_meeting_speaker(
            pool, meeting_id, speaker, speaker,
        ).await.map_err(|error| Meeting(format!("Could not link the named speaker: {error}")))?;
        identity = sqlx::query_as(
            "SELECT p.id, p.display_name FROM person_speakers ps JOIN people p ON p.id = ps.person_id \
             WHERE ps.meeting_id = ? AND ps.speaker_label = ?",
        ).bind(meeting_id).bind(speaker).fetch_optional(pool).await.map_err(failed)?;
    }
    let (person_id, name) = identity.ok_or_else(|| Meeting("Could not link this named speaker to a contact.".into()))?;
    let folder: Option<String> = sqlx::query_scalar("SELECT folder_path FROM meetings WHERE id = ?")
        .bind(meeting_id).fetch_optional(pool).await.map_err(failed)?.flatten();
    let folder = folder.ok_or_else(|| Meeting("This meeting has no saved audio.".into()))?;
    let Ok(crate::audio::capture_source::RecordingAudio::Separate { system: track, .. }) =
        crate::audio::capture_source::RecordingAudio::in_folder(Path::new(&folder))
    else {
        return Err(Meeting(
            "This meeting has no separate call audio to learn from. Recordings made with Save audio on keep it; imported files do not.".into(),
        ));
    };
    let no_clear_turn = || Meeting(format!(
        "{name} has no clear turn of 2 to 15 seconds, with nobody talking over them, in this meeting."
    ));
    let vectors = tokio::task::spawn_blocking(move || embed_turns(&track, &turns))
        .await.map_err(|error| Meeting(error.to_string()))?.map_err(|error| Meeting(error.to_string()))?;
    if vectors.is_empty() {
        return Err(no_clear_turn());
    }
    Ok((person_id, name, share_of(meeting_id, &vectors)))
}

/// Adds (or, with `replace`, rebuilds from) meeting shares of a contact's
/// voice and saves it.
fn store_shares(person_id: &str, name: &str, shares: Vec<VoiceSource>, replace: bool) -> Result<VoiceProfileInfo, EnrollError> {
    use EnrollError::{Meeting, Unavailable};
    let _guard = PROFILE_WRITE.lock().map_err(|_| Unavailable("Voice profile lock poisoned".into()))?;
    let mut profiles = load().map_err(|error| Unavailable(error.to_string()))?;
    let existing = profiles.iter().position(|profile| profile.person_id == person_id);
    let earlier = match existing {
        Some(index) if !replace => profiles[index].shares(),
        _ => Vec::new(),
    };
    let profile = build_profile(person_id.to_string(), name.to_string(), merge_shares(earlier, shares))
        .map_err(|error| Meeting(error.to_string()))?;
    if existing.is_none() && profiles.len() >= MAX_PROFILES {
        return Err(Unavailable(format!("Meetily keeps up to {MAX_PROFILES} voices. Forget one to learn another.")));
    }
    let info = profile.info();
    match existing {
        Some(index) => profiles[index] = profile,
        None => profiles.push(profile),
    }
    save(&profiles).map_err(|error| Unavailable(error.to_string()))?;
    Ok(info)
}

/// Learns a named speaker's voice from one meeting. A voice learned before
/// keeps its other meetings; this meeting's share is added or replaced.
#[tauri::command]
pub async fn enroll_voice_profile(
    state: tauri::State<'_, crate::state::AppState>,
    meeting_id: String,
    speaker: String,
) -> Result<VoiceProfileInfo, String> {
    let (person_id, name, share) = meeting_share(state.db_manager.pool(), &meeting_id, &speaker).await?;
    Ok(store_shares(&person_id, &name, vec![share], false)?)
}

/// Learns a contact's voice. With a meeting, that meeting's audio is added to
/// the voice; without one, the voice is rebuilt from all their recent
/// meetings, so it picks up everything recorded since it was first learned.
#[tauri::command]
pub async fn enroll_person_voice(
    state: tauri::State<'_, crate::state::AppState>,
    person_id: String,
    meeting_id: Option<String>,
) -> Result<VoiceProfileInfo, String> {
    let pool = state.db_manager.pool();
    let name: String = sqlx::query_scalar("SELECT display_name FROM people WHERE id = ?")
        .bind(&person_id).fetch_optional(pool).await.map_err(|error| error.to_string())?
        .ok_or("Contact not found")?;
    let meetings: Vec<(String, String)> = sqlx::query_as(
        "SELECT ps.meeting_id, ps.speaker_label FROM person_speakers ps \
         JOIN meetings m ON m.id = ps.meeting_id \
         WHERE ps.person_id = ? AND (? IS NULL OR ps.meeting_id = ?) \
         ORDER BY m.created_at DESC LIMIT ?",
    ).bind(&person_id).bind(&meeting_id).bind(&meeting_id).bind(MAX_SOURCES as i64)
        .fetch_all(pool).await.map_err(|error| error.to_string())?;
    if meetings.is_empty() {
        return Err(format!("{name} is not named as a speaker in a saved meeting yet."));
    }
    let tried = meetings.len();
    let mut shares = Vec::new();
    let mut last_problem = String::new();
    // Oldest first, so the newest meetings are the ones a full list keeps.
    for (meeting, label) in meetings.into_iter().rev() {
        match meeting_share(pool, &meeting, &label).await {
            Ok((_, _, share)) => shares.push(share),
            Err(EnrollError::Unavailable(message)) => return Err(message),
            Err(EnrollError::Meeting(message)) => last_problem = message,
        }
    }
    if shares.is_empty() {
        if tried == 1 {
            return Err(last_problem);
        }
        return Err(format!(
            "None of {name}'s last {tried} meetings has clear call audio of them. Learning a voice needs meetings recorded with Save audio on, where they speak for turns of 2 to 15 seconds."
        ));
    }
    Ok(store_shares(&person_id, &name, shares, meeting_id.is_none())?)
}

/// Voices Meetily knows, each under its contact's current name. A voice whose
/// contact no longer exists is forgotten here.
#[tauri::command]
pub async fn list_voice_profiles(state: tauri::State<'_, crate::state::AppState>) -> Result<Vec<VoiceProfileInfo>, String> {
    let people: HashMap<String, String> = sqlx::query_as::<_, (String, String)>("SELECT id, display_name FROM people")
        .fetch_all(state.db_manager.pool()).await.map_err(|error| error.to_string())?
        .into_iter().collect();
    let _guard = PROFILE_WRITE.lock().map_err(|_| "Voice profile lock poisoned")?;
    let mut profiles = load().map_err(|error| error.to_string())?;
    if reconcile_with_contacts(&mut profiles, &people) {
        save(&profiles).map_err(|error| error.to_string())?;
    }
    Ok(profiles.iter().map(VoiceProfile::info).collect())
}

#[tauri::command]
pub fn delete_voice_profile(person_id: String) -> Result<(), String> {
    edit_profiles(|profiles| forget(profiles, &person_id)).map_err(|error| error.to_string())
}

/// Loads the saved voices, applies a change, and saves them if it changed any.
fn edit_profiles(change: impl FnOnce(&mut Vec<VoiceProfile>) -> bool) -> Result<()> {
    let _guard = PROFILE_WRITE.lock().map_err(|_| anyhow::anyhow!("Voice profile lock poisoned"))?;
    let mut profiles = load()?;
    if change(&mut profiles) {
        save(&profiles)?;
    }
    Ok(())
}

fn rename(profiles: &mut [VoiceProfile], person_id: &str, name: &str) -> bool {
    let mut changed = false;
    for profile in profiles.iter_mut().filter(|profile| profile.person_id == person_id && profile.name != name) {
        profile.name = name.to_string();
        changed = true;
    }
    changed
}

/// The kept contact learns from both voices' meetings, or takes over the
/// merged contact's voice when it had none.
fn merge(profiles: &mut Vec<VoiceProfile>, source_id: &str, target_id: &str, target_name: &str) -> bool {
    let Some(index) = profiles.iter().position(|profile| profile.person_id == source_id) else {
        return rename(profiles, target_id, target_name);
    };
    let source = profiles.remove(index);
    if let Some(target) = profiles.iter_mut().find(|profile| profile.person_id == target_id) {
        if let Ok(combined) = build_profile(target_id.to_string(), target_name.to_string(), merge_shares(target.shares(), source.shares())) {
            *target = combined;
        }
    } else {
        profiles.push(VoiceProfile { person_id: target_id.to_string(), ..source });
    }
    rename(profiles, target_id, target_name);
    true
}

fn forget(profiles: &mut Vec<VoiceProfile>, person_id: &str) -> bool {
    let before = profiles.len();
    profiles.retain(|profile| profile.person_id != person_id);
    profiles.len() != before
}

/// `people` maps each contact id to its current name.
fn reconcile_with_contacts(profiles: &mut Vec<VoiceProfile>, people: &HashMap<String, String>) -> bool {
    let before = profiles.len();
    profiles.retain(|profile| people.contains_key(&profile.person_id));
    let mut changed = profiles.len() != before;
    for profile in profiles.iter_mut() {
        if let Some(name) = people.get(&profile.person_id) {
            if &profile.name != name {
                profile.name = name.clone();
                changed = true;
            }
        }
    }
    changed
}

// Contact edits keep the voices in step, so a matched voice is always named
// and linked like its contact. A failure here never fails the contact edit.

pub fn contact_renamed(person_id: &str, name: &str) {
    if let Err(error) = edit_profiles(|profiles| rename(profiles, person_id, name)) {
        log::warn!("Could not rename a voice profile: {error}");
    }
}

pub fn contacts_merged(source_id: &str, target_id: &str, target_name: &str) {
    if let Err(error) = edit_profiles(|profiles| merge(profiles, source_id, target_id, target_name)) {
        log::warn!("Could not move a voice profile to the merged contact: {error}");
    }
}

pub fn contact_deleted(person_id: &str) {
    if let Err(error) = edit_profiles(|profiles| forget(profiles, person_id)) {
        log::warn!("Could not forget a deleted contact's voice: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn enrollment_uses_only_confirmed_system_turns_with_clean_intervals() {
        let line = |source, name: &str, start, end, edited| SpeakerTurn {
            id: String::new(),
            speaker: Some(name.into()),
            capture_source: source,
            speaker_edited: edited,
            audio_start_time: Some(start),
            audio_end_time: Some(end),
        };
        let system = Some(CaptureSource::System);
        let mic = Some(CaptureSource::Mic);
        let rows = [
            line(mic, "Casey", 0.0, 3.0, true),
            line(None, "Casey", 3.0, 6.0, true),
            line(system, "Casey", 6.0, 8.0, true),
            line(mic, "Sam", 6.0, 12.0, true),
            line(system, "Casey", 8.0, 11.0, false),
            line(system, "Casey", 11.0, 15.0, true),
            line(None, "Casey", 12.0, 13.0, true),
            line(system, "Sam", 15.0, 22.0, true),
            line(system, "Casey", 17.0, 19.0, true),
            line(system, "Casey", 19.0, 22.0, true),
            line(system, "Casey", 22.0, 37.0, true),
            line(system, "Casey", 37.0, 38.0, true),
            line(system, "Casey", 38.0, f64::INFINITY, true),
        ];
        assert_eq!(clear_system_turns(&rows, "Casey"), [(6.0, 8.0), (22.0, 37.0)]);
        assert!(clear_system_turns(&rows, "Sam").is_empty());
    }

    #[test]
    fn offline_matches_require_independent_clean_system_intervals() {
        let span = |speaker, start, end| super::super::DiarizationSegment {
            speaker, start, end, overlapped: false,
        };
        let segments = [
            span(7, 2.0, 4.0),
            span(0, 0.0, 2.0),
            span(7, 4.0, 8.0),
            span(7, 4.0, 8.0),
            span(1, 8.0, 13.0),
            span(2, 9.0, 9.2),
            span(0, 9.5, 12.5),
            super::super::DiarizationSegment { overlapped: true, ..span(7, 13.0, 16.0) },
            span(7, 16.0, 31.0),
            span(7, 31.0, 33.0),
            span(0, -1.0, 1.0),
            span(1, f32::NAN, 15.0),
        ];
        assert_eq!(clean_match_windows(&segments, 32 * 16_000), [
            (0, 0..32_000), (7, 32_000..64_000), (7, 256_000..496_000),
        ]);
    }

    #[test]
    fn conflicting_turns_cannot_name_a_channel_by_their_mean() {
        let first = voice("p1", "Ada");
        let mut second = voice("p2", "Bob");
        second.embedding.swap(0, 1);
        let mut third = voice("p3", "Casey");
        third.embedding[..2].fill(std::f32::consts::FRAC_1_SQRT_2);
        let a = first.embedding.clone();
        let b = second.embedding.clone();
        let profiles = [first, second, third];
        assert_eq!(agreed_match(&[a.clone(), a.clone()], &profiles).unwrap().person_id, "p1");
        assert!(agreed_match(&[a.clone(), b.clone()], &profiles).is_none());
        assert!(agreed_match(&[a.clone(), vec![0.0; 128]], &profiles).is_none());
        assert!(agreed_match(&[a.clone(), a.clone(), a.clone(), a.clone(), a, b], &profiles).is_none());
    }

    #[test]
    fn matching_requires_margin_and_correct_dimension() {
        let mut vector = vec![0.0; 128]; vector[0] = 1.0;
        let profile = VoiceProfile { person_id: "p1".into(), name: "Alice".into(), embedding: vector.clone(), samples: 2, model: MODEL.into(), sources: Vec::new() };
        assert_eq!(best_match(&vector, &[profile.clone()]).unwrap().name, "Alice");
        assert!(best_match(&vector, &[profile.clone(), profile]).is_none());
        assert!(best_match(&[1.0, 0.0], &[]).is_none());
        for reserved in ["You", "Jay (You)", "Guest", "Unknown", "Speaker 0", "Alice + Bob"] {
            assert!(best_match(&vector, &[voice("p1", reserved)]).is_none());
        }
        assert!(best_match(&vector, &[voice("", "Sam")]).is_none());
    }

    fn voice(person_id: &str, name: &str) -> VoiceProfile {
        let mut embedding = vec![0.0; 128];
        embedding[0] = 1.0;
        VoiceProfile { person_id: person_id.into(), name: name.into(), embedding, samples: 2, model: MODEL.into(), sources: Vec::new() }
    }

    /// A share of `turns` turns pointing along axis `axis`.
    fn share(meeting_id: &str, axis: usize, turns: u32) -> VoiceSource {
        let mut sum = vec![0.0; 128];
        sum[axis] = turns as f32;
        VoiceSource { meeting_id: meeting_id.into(), sum, turns }
    }

    #[test]
    fn renaming_a_contact_renames_only_their_voice() {
        let mut profiles = vec![voice("p1", "Alice"), voice("p2", "Bob")];
        assert!(rename(&mut profiles, "p1", "Alice Smith"));
        assert_eq!(profiles[0].name, "Alice Smith");
        assert_eq!(profiles[1].name, "Bob");
        assert!(!rename(&mut profiles, "p1", "Alice Smith"));
    }

    #[test]
    fn merging_contacts_combines_their_voices() {
        // Only the merged contact had a voice: it moves to the kept contact.
        let mut profiles = vec![voice("dup", "Al")];
        assert!(merge(&mut profiles, "dup", "kept", "Alice"));
        assert_eq!((profiles[0].person_id.as_str(), profiles[0].name.as_str()), ("kept", "Alice"));

        // Both had one: the kept contact learns from both.
        let mut profiles = vec![voice("dup", "Al"), voice("kept", "Alice")];
        assert!(merge(&mut profiles, "dup", "kept", "Alice"));
        assert_eq!(profiles.len(), 1);
        assert_eq!(profiles[0].person_id, "kept");
        assert_eq!(profiles[0].samples, 4);
        assert_eq!(profiles[0].info().meetings, 2);

        // Neither had one: nothing to save.
        let mut profiles = vec![voice("other", "Bob")];
        assert!(!merge(&mut profiles, "dup", "kept", "Alice"));
    }

    #[test]
    fn deleted_and_missing_contacts_lose_their_voices() {
        let mut profiles = vec![voice("p1", "Alice"), voice("p2", "Bob")];
        assert!(forget(&mut profiles, "p2"));
        assert!(!forget(&mut profiles, "p2"));
        assert_eq!(profiles.len(), 1);

        let mut profiles = vec![voice("p1", "Alice"), voice("gone", "Carol")];
        let people = HashMap::from([("p1".to_string(), "Alice Smith".to_string())]);
        assert!(reconcile_with_contacts(&mut profiles, &people));
        assert_eq!(profiles.len(), 1);
        assert_eq!(profiles[0].name, "Alice Smith");
        assert!(!reconcile_with_contacts(&mut profiles, &people));
    }

    #[test]
    fn learning_from_a_meeting_again_replaces_its_share() {
        let first = build_profile("p1".into(), "Alice".into(), merge_shares(Vec::new(), vec![share("m1", 0, 4)])).unwrap();
        let again = merge_shares(first.shares(), vec![share("m1", 0, 6)]);
        assert_eq!(again.len(), 1);
        assert_eq!(build_profile("p1".into(), "Alice".into(), again).unwrap().samples, 6);
    }

    #[test]
    fn a_new_meeting_adds_to_the_voice() {
        let first = build_profile("p1".into(), "Alice".into(), vec![share("m1", 0, 3)]).unwrap();
        let updated = build_profile("p1".into(), "Alice".into(), merge_shares(first.shares(), vec![share("m2", 1, 3)])).unwrap();
        assert_eq!((updated.samples, updated.info().meetings), (6, 2));
        // Equal turns on two axes point between them.
        assert!((updated.embedding[0] - updated.embedding[1]).abs() < 1e-6);
    }

    #[test]
    fn an_older_profile_counts_as_one_earlier_share() {
        let legacy = voice("p1", "Alice");
        let shares = merge_shares(legacy.shares(), vec![share("m1", 1, 2)]);
        assert_eq!(shares.len(), 2);
        assert_eq!(shares[0].meeting_id, "");
        assert_eq!(shares[0].turns, 2);
    }

    #[test]
    fn only_the_latest_meetings_are_kept() {
        let shares: Vec<_> = (0..MAX_SOURCES + 3).map(|index| share(&format!("m{index}"), 0, 1)).collect();
        let kept = merge_shares(Vec::new(), shares);
        assert_eq!(kept.len(), MAX_SOURCES);
        assert_eq!(kept[0].meeting_id, "m3");
    }

    #[test]
    fn turns_are_taken_from_across_the_meeting() {
        let turns: Vec<u32> = (0..100).collect();
        let picked = spread(&turns, 20);
        assert_eq!(picked.len(), 20);
        assert_eq!((picked[0], picked[19]), (0, 95));
        assert_eq!(spread(&turns[..5], 20).len(), 5);
    }

    #[test]
    fn a_voice_needs_two_clear_turns() {
        assert!(build_profile("p1".into(), "Alice".into(), vec![share("m1", 0, 1)]).is_err());
        assert!(build_profile("p1".into(), "Alice".into(), vec![share("m1", 0, 1), share("m2", 0, 1)]).is_ok());
    }
}
