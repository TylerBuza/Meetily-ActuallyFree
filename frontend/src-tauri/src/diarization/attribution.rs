//! Align a completed diarization with saved ASR turns. The caller supplies the
//! two model results separately: both may contain channel 0, for unrelated voices.
use super::{voice_profiles::MatchedProfile, DiarizationResult, DiarizationSegment};
use crate::audio::capture_source::CaptureSource;
use crate::database::repositories::person::{
    is_local_label, is_person_name, normalize_person_name, removed_speaker_names, PeopleRepository,
};
use crate::database::repositories::transcript::{speaker_turns, SpeakerTurn, TurnSpan as Span};
use anyhow::Result;
use std::collections::{BTreeMap, HashMap, HashSet};

#[cfg(test)]
mod tests;

pub(super) struct MeetingTimeline {
    /// `Some` even when the microphone was silent. `None` means one mixed file.
    mic: Option<Track>,
    channels: Track,
    voiceprint: Option<usize>,
    pub num_speakers: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Voice {
    Local,
    Channel(usize),
}

struct Names {
    manual: HashMap<usize, String>,
    profiles: HashMap<usize, MatchedProfile>,
    used: HashSet<MatchedProfile>,
}

impl MeetingTimeline {
    pub fn separate(mic: DiarizationResult, system: DiarizationResult) -> Self {
        Self {
            mic: Some(Track::new(mic.segments, |_| Voice::Local)),
            channels: Track::new(system.segments, Voice::Channel),
            // Even a local voiceprint on the system file (e.g. echo) does
            // not make a remote turn microphone audio.
            voiceprint: None,
            num_speakers: 1 + system.num_speakers,
        }
    }

    pub fn mixed(result: DiarizationResult) -> Self {
        let voiceprint = result.user_speaker;
        Self {
            mic: None,
            channels: Track::new(result.segments, |channel| {
                if voiceprint == Some(channel) {
                    Voice::Local
                } else {
                    Voice::Channel(channel)
                }
            }),
            voiceprint,
            num_speakers: result.num_speakers,
        }
    }

    fn activity(&self, line: Span, source: Option<CaptureSource>) -> Activity {
        let mut activity = Activity::new();
        // Filter before ranking: a long mic segment would otherwise mask a
        // short remote reply, even if we removed "You" from the final label.
        match (source, &self.mic) {
            (Some(CaptureSource::System), Some(_)) => self.channels.clip(line, &mut activity),
            (Some(CaptureSource::Mic), Some(mic)) => mic.clip(line, &mut activity),
            (None, mic) => {
                if let Some(mic) = mic {
                    mic.clip(line, &mut activity);
                }
                self.channels.clip(line, &mut activity);
            }
            // A mixed file cannot isolate the track of a known ASR turn.
            (Some(_), None) => {}
        }
        activity
    }

    /// Only an explicit name on a known system turn with a single clearly
    /// aligned voice can label other turns of that voice in this run. Channel
    /// IDs from any previous run have no bearing on this correspondence.
    fn matching_names(
        &self,
        rows: &[SpeakerTurn],
        mut profiles: HashMap<usize, MatchedProfile>,
    ) -> Names {
        let mut candidates = HashSet::new();
        for row in rows {
            if !row.speaker_edited || row.capture_source != Some(CaptureSource::System) {
                continue;
            }
            let Some(name) = row.speaker.as_deref().map(str::trim) else {
                continue;
            };
            if !is_person_name(name) {
                continue;
            }
            let Some(line) = Span::of(row) else { continue };
            let activity = self.activity(line, row.capture_source);
            // Pyannote can flag overlap even when the other voice was too
            // short to survive embedding. It is still unsafe to teach a name.
            if activity.len() != 1 || self.channels.on_line(line).any(|r| r.overlapped) {
                continue;
            }
            if let Some((&Voice::Channel(channel), spans)) = activity.first_key_value() {
                if supports_name(line, spans) {
                    candidates.insert((channel, name));
                }
            }
        }
        let mut channels = HashMap::new();
        let mut names = HashMap::new();
        for &(channel, name) in &candidates {
            *channels.entry(channel).or_insert(0) += 1;
            *names.entry(normalize_person_name(name)).or_insert(0) += 1;
        }
        // A conflicted manual assignment is not permission to resolve it
        // using a profile. Do not collapse two model channels into one person
        // when neither has a unique claim on the contact.
        let mut matches = HashMap::new();
        for profile in profiles.values() {
            *matches.entry(profile.person_id.clone()).or_insert(0) += 1;
        }
        profiles.retain(|channel, profile| {
            !channels.contains_key(channel)
                && !names.contains_key(&normalize_person_name(&profile.name))
                && matches[&profile.person_id] == 1
        });
        let manual = candidates
            .into_iter()
            .filter(|(channel, name)| {
                channels[channel] == 1 && names[&normalize_person_name(name)] == 1
            })
            .map(|(channel, name)| (channel, name.to_owned()))
            .collect();
        Names {
            manual,
            profiles,
            used: HashSet::new(),
        }
    }

    fn label(&self, row: &SpeakerTurn, solo: bool, names: &mut Names) -> Option<String> {
        if row.keep_label() {
            return row.speaker.clone();
        }
        let separate = self.mic.is_some();
        let line = Span::of(row);
        match row.capture_source {
            Some(CaptureSource::Mic) => return Some(CaptureSource::Mic.default_label().into()),
            // A missing timestamp rules out model alignment but does not
            // erase the original track. Keep usable remote labels; discard
            // stale local components even on an untimed, mixed or solo pass.
            Some(CaptureSource::System) if !separate || solo || line.is_none() => {
                return row
                    .speaker
                    .clone()
                    .filter(|label| {
                        !label.trim().is_empty() && !label.split(" + ").any(is_local_label)
                    })
                    .or_else(|| Some(CaptureSource::System.default_label().into()));
            }
            _ => {}
        }
        let Some(line) = line else {
            return row.speaker.clone();
        };
        let activity = self.activity(line, row.capture_source);
        let voices = speakers_on_line(&activity);
        let mut labels = Vec::new();
        for voice in voices {
            let name = match voice {
                Voice::Local => "You".to_owned(),
                Voice::Channel(channel)
                    if row.capture_source == Some(CaptureSource::System)
                        && supports_name(line, &activity[&voice]) =>
                {
                    if let Some(name) = names.manual.get(&channel) {
                        name.clone()
                    } else if let Some(profile) = names.profiles.get(&channel) {
                        names.used.insert(profile.clone());
                        profile.name.clone()
                    } else {
                        format!("Speaker {}", channel + 1)
                    }
                }
                Voice::Channel(channel) => {
                    // Unclassified and weakly aligned rows cannot inherit a
                    // system-only name. Keep the channel anonymous.
                    let display = if self.voiceprint.is_some_and(|local| channel > local) {
                        channel
                    } else {
                        channel + 1
                    };
                    format!("Speaker {display}")
                }
            };
            if !labels.contains(&name) {
                labels.push(name);
            }
            if labels.len() == 3 {
                break;
            }
        }
        if row.capture_source == Some(CaptureSource::System) && labels.is_empty() {
            return Some(CaptureSource::System.default_label().into());
        }
        if row.capture_source.is_none() && separate {
            // Retain the old non-exclusive display hints on this legacy row
            // only. They never restrict the timeline or vote for an identity.
            retain_legacy_hint(row.speaker.as_deref(), !solo, &mut labels);
        }
        if labels.is_empty() {
            row.speaker.clone()
        } else {
            labels.truncate(3);
            Some(labels.join(" + "))
        }
    }
}

type Activity = BTreeMap<Voice, Vec<Span>>;

struct Region {
    span: Span,
    voice: Voice,
    overlapped: bool,
    through: u64,
}

struct Track(Vec<Region>);

impl Track {
    fn new(segments: Vec<DiarizationSegment>, voice: impl Fn(usize) -> Voice) -> Self {
        let mut regions: Vec<_> = segments
            .into_iter()
            .filter_map(|s| {
                Some(Region {
                    span: Span::seconds(s.start.into(), s.end.into())?,
                    voice: voice(s.speaker),
                    overlapped: s.overlapped,
                    through: 0,
                })
            })
            .collect();
        regions.sort_by_key(|r| r.span.start);
        // Prefix maximum end permits seeking into a long meeting without
        // skipping a speaker whose interval spans several shorter replies.
        let mut through = 0;
        for region in &mut regions {
            through = through.max(region.span.end);
            region.through = through;
        }
        Self(regions)
    }

    fn on_line(&self, line: Span) -> impl Iterator<Item = &Region> {
        let first = self.0.partition_point(|r| r.through <= line.start);
        self.0[first..]
            .iter()
            .take_while(move |r| r.span.start < line.end)
            .filter(move |r| r.span.end > line.start)
    }

    fn clip(&self, line: Span, activity: &mut Activity) {
        for region in self.on_line(line) {
            let Some(span) = line.intersect(region.span) else {
                continue;
            };
            let spans = activity.entry(region.voice).or_default();
            // The same voice can have overlapping model windows. Score the
            // union of its active time only once.
            if let Some(last) = spans.last_mut().filter(|s| s.end >= span.start) {
                last.end = last.end.max(span.end);
            } else {
                spans.push(span);
            }
        }
    }
}

fn total(spans: &[Span]) -> u64 {
    spans.iter().map(|span| span.duration()).sum()
}

// Both sides of a name transfer need substantial support. A short sliver
// of a neighbouring channel can win a sparse interval by default.
fn supports_name(line: Span, spans: &[Span]) -> bool {
    let covered = total(spans);
    covered > 50 && covered >= line.duration().div_ceil(2)
}

fn speakers_on_line(activity: &Activity) -> Vec<Voice> {
    let mut ranked: Vec<_> = activity
        .iter()
        .map(|(&voice, spans)| (voice, total(spans)))
        .collect();
    ranked.sort_by_key(|&(_, duration)| std::cmp::Reverse(duration));
    let Some(&(_, primary_duration)) = ranked.first() else {
        return Vec::new();
    };
    let cutoff = primary_duration.div_ceil(5).max(80);
    let tied = ranked.partition_point(|&(_, duration)| duration == primary_duration);
    let simultaneous = |first: Voice, second: Voice| {
        activity[&first].iter().any(|a| {
            activity[&second]
                .iter()
                .any(|b| a.intersect(*b).is_some_and(|s| s.duration() >= 80))
        })
    };
    // Equally supported sequential voices have no single winner. Check every
    // tied pair so permuting the raw model channels cannot resolve the tie.
    let mut voices = Vec::with_capacity(3);
    for &(voice, _) in &ranked[..tied] {
        if voices.iter().any(|&other| !simultaneous(voice, other)) {
            return Vec::new();
        }
        voices.push(voice);
    }
    for &(voice, duration) in &ranked[tied..] {
        if duration < cutoff || voices.len() >= 3 {
            break;
        }
        if ranked[..tied]
            .iter()
            .any(|&(primary, _)| simultaneous(voice, primary))
        {
            voices.push(voice);
        }
    }
    // Limit the display by support before sorting labels into the existing
    // local-first order. A higher-numbered primary must survive the cap.
    voices.truncate(3);
    voices.sort_unstable();
    voices
}

fn retain_legacy_hint(existing: Option<&str>, allow_remote_hint: bool, labels: &mut Vec<String>) {
    let Some(existing) = existing else { return };
    if labels.is_empty() {
        return;
    }
    // A second pass over "You + Guest" must not forget a hint retained
    // during the first. These components never filter either model timeline.
    let has = |hint| {
        existing
            .split(" + ")
            .any(|part| part.trim().eq_ignore_ascii_case(hint))
    };
    if has("you") {
        labels.retain(|label| !label.eq_ignore_ascii_case("you"));
        labels.insert(0, "You".to_owned());
    }
    if allow_remote_hint
        && has("guest")
        && labels.iter().all(|label| label.eq_ignore_ascii_case("you"))
    {
        labels.push("Guest".to_owned());
    }
}

/// Inference is complete. Read and update one SQLite snapshot so a concurrent
/// rename cannot be overwritten by stale model output. Never rewrite ASR data.
#[cfg(test)]
pub(super) async fn apply_labels(
    pool: &sqlx::SqlitePool,
    meeting_id: &str,
    timeline: MeetingTimeline,
    profiles: HashMap<usize, MatchedProfile>,
    solo: bool,
) -> Result<Vec<(String, String)>> {
    let mut tx = pool.begin().await?;
    let assignments =
        apply_labels_in_transaction(&mut tx, meeting_id, timeline, profiles, solo).await?;
    tx.commit().await?;
    Ok(assignments)
}

/// A caller with its own queue or cancellation checks can use the very same
/// assignment path and decide whether to commit. Mirror the JSON only after
/// the caller has committed the transaction.
pub(super) async fn apply_labels_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    meeting_id: &str,
    timeline: MeetingTimeline,
    profiles: HashMap<usize, MatchedProfile>,
    solo: bool,
) -> Result<Vec<(String, String)>> {
    let rows = speaker_turns(tx, meeting_id).await?;
    if rows.is_empty() {
        // The meeting may have been deleted during inference. Do not recreate
        // its JSON or enroll a voiceprint from a discarded pass.
        sqlx::query("SELECT 1 FROM meetings WHERE id = ?")
            .bind(meeting_id)
            .fetch_one(&mut **tx)
            .await?;
    }
    let mut verified = HashMap::new();
    for (channel, profile) in profiles {
        if PeopleRepository::profile_is_current(tx, meeting_id, &profile.person_id, &profile.name)
            .await?
        {
            verified.insert(channel, profile);
        }
    }
    let (assignments, updates, used, removed) = tokio::task::spawn_blocking(move || {
        let mut names = timeline.matching_names(&rows, verified);
        let mut assignments = Vec::new();
        let mut updates = Vec::new();
        for row in &rows {
            if let Some(label) = timeline.label(row, solo, &mut names) {
                if row.speaker.as_ref() != Some(&label) {
                    updates.push((row.id.clone(), label.clone()));
                }
                if !label.trim().is_empty() {
                    assignments.push((row.id.clone(), label));
                }
            }
        }
        let removed =
            removed_speaker_names(&rows, assignments.iter().map(|(_, name)| name.as_str()));
        (assignments, updates, names.used, removed)
    })
    .await?;
    for (id, label) in updates {
        sqlx::query("UPDATE transcripts SET speaker = ? WHERE id = ? AND meeting_id = ?")
            .bind(label)
            .bind(id)
            .bind(meeting_id)
            .execute(&mut **tx)
            .await?;
    }
    PeopleRepository::unlink_removed_speakers(tx, meeting_id, removed).await?;
    // Explicit edits already own their contact links. Only a voiceprint
    // actually used for a label can add a link during this pass.
    for profile in used {
        PeopleRepository::link_matched_profile(tx, meeting_id, &profile.person_id, &profile.name)
            .await?;
    }
    Ok(assignments)
}

pub(super) async fn mirror_transcripts(
    pool: &sqlx::SqlitePool,
    meeting_id: &str,
    folder: &std::path::Path,
) -> Result<()> {
    let rows = sqlx::query_as::<_, crate::api::TranscriptSegment>(
        "SELECT id, transcript AS text, timestamp, audio_start_time, audio_end_time, duration,
             speaker, capture_source, speaker_edited
         FROM transcripts WHERE meeting_id = ? ORDER BY audio_start_time, rowid",
    )
    .bind(meeting_id)
    .fetch_all(pool)
    .await?;
    crate::audio::common::write_transcripts_json(folder, &rows)
}
