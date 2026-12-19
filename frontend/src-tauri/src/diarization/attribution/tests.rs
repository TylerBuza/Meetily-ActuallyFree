//! Synthetic model outputs in recording-relative seconds. These exercise the
//! same timeline, scoring and SQL transaction used after either engine returns.
use super::*;
use crate::api::{MeetingTranscript, TranscriptSegment};
use crate::database::repositories::{
    meeting::MeetingsRepository, transcript::TranscriptsRepository,
};
use CaptureSource::{Mic, System};

fn result(spans: &[(usize, f32, f32)]) -> DiarizationResult {
    DiarizationResult {
        segments: spans
            .iter()
            .map(|&(speaker, start, end)| DiarizationSegment {
                speaker,
                start,
                end,
                overlapped: false,
            })
            .collect(),
        num_speakers: spans.iter().map(|s| s.0).collect::<HashSet<_>>().len(),
        duration: 60.0,
        user_speaker: None,
    }
}

fn turn(track: Option<CaptureSource>, label: &str, start: f64, end: f64) -> SpeakerTurn {
    SpeakerTurn {
        id: String::new(),
        speaker: (!label.is_empty()).then(|| label.to_owned()),
        speaker_edited: false,
        capture_source: track,
        audio_start_time: Some(start),
        audio_end_time: Some(end),
    }
}

fn label(timeline: &MeetingTimeline, row: &SpeakerTurn, solo: bool) -> Option<String> {
    let mut names = Names {
        manual: HashMap::new(),
        profiles: HashMap::new(),
        used: HashSet::new(),
    };
    timeline.label(row, solo, &mut names)
}

#[test]
fn dual_track_filter_precedes_primary_and_secondary_votes() {
    // A 20 s mic interval would swamp both remote channels under a global
    // 20% cutoff. Even an engine's system-file voiceprint is not a mic turn.
    let mut system = result(&[(5, 4.2, 4.6), (0, 4.0, 4.4)]);
    system.user_speaker = Some(0);
    let timeline = MeetingTimeline::separate(result(&[(5, 0.0, 20.0)]), system);
    assert_eq!(timeline.num_speakers, 3);
    for raw in [
        "You",
        "Guest",
        "Speaker 0",
        "You + Speaker 1",
        "You + Alice",
        "",
    ] {
        let local = turn(Some(Mic), raw, 0.0, 20.0);
        let remote = turn(Some(System), raw, 0.0, 20.0);
        assert_eq!(label(&timeline, &local, false).as_deref(), Some("You"));
        assert_eq!(
            label(&timeline, &remote, false).as_deref(),
            Some("Speaker 1 + Speaker 6")
        );
    }
    let missed = turn(Some(System), "You", 6.0, 7.0);
    assert_eq!(label(&timeline, &missed, false).as_deref(), Some("Guest"));
    let mic_gap = turn(Some(Mic), "Speaker 3", 20.0, 21.0);
    assert_eq!(label(&timeline, &mic_gap, false).as_deref(), Some("You"));
}

#[test]
fn timestamps_are_half_open_and_secondary_activity_must_be_simultaneous() {
    let timeline = MeetingTimeline::separate(
        result(&[]),
        result(&[
            (4, 1.0, 1.2),
            (0, 1.2, 1.6),
            (1, 1.6, 2.0),
            (1, 2.0, 2.08),
            (0, 2.0, 2.4),
            (0, 3.0, 3.4),
            (1, 3.0, 3.079),
            // Duplicate model windows must not outvote a longer sequential voice.
            (1, 4.3, 4.7),
            (0, 4.0, 4.3),
            (0, 4.0, 4.3),
            (9, f32::NAN, 8.0),
            (9, 5.0, f32::INFINITY),
            (9, 8.0, 7.0),
        ]),
    );
    for (start, end, expected) in [
        (1.2, 1.6, "Speaker 1"),
        (1.2, 2.0, "Guest"), // sequential tie
        (1.2, 1.95, "Speaker 1"),
        (2.0, 2.4, "Speaker 1 + Speaker 2"), // exactly 80ms and 20%
        (3.0, 3.4, "Speaker 1"),
        (4.0, 4.7, "Speaker 2"),
        (5.0, 8.0, "Guest"),
    ] {
        let row = turn(Some(System), "Guest", start, end);
        assert_eq!(
            label(&timeline, &row, false).as_deref(),
            Some(expected),
            "{start}..{end}"
        );
    }
    for (start, end) in [
        (1.2, 1.2),
        (2.0, 1.0),
        (-1.0, 1.5),
        (1.0, f64::INFINITY),
        (f64::NAN, 1.5),
    ] {
        let row = turn(Some(System), "Speaker 8", start, end);
        assert_eq!(label(&timeline, &row, false), row.speaker);
    }
    let mut row = turn(Some(System), "Speaker 8", 1.2, 1.6);
    row.audio_end_time = None;
    assert_eq!(label(&timeline, &row, false), row.speaker);
}

#[test]
fn missing_times_still_respect_the_saved_track_and_explicit_edits() {
    let timeline = MeetingTimeline::separate(result(&[]), result(&[(2, 0.0, 3.0)]));
    for (source, raw, expected) in [
        (Some(Mic), "Speaker 7", "You"),
        (Some(System), "You", "Guest"),
        (Some(System), "Guest + Mae ( YOU )", "Guest"),
        (Some(System), "Mae (You)", "Guest"),
        (Some(System), "Speaker 3", "Speaker 3"),
        (Some(System), "Mae", "Mae"),
        (None, "Mae (You)", "Mae (You)"),
    ] {
        let mut row = turn(source, raw, 0.0, 1.0);
        row.audio_start_time = None;
        assert_eq!(label(&timeline, &row, false).as_deref(), Some(expected));
        row.speaker_edited = true;
        assert_eq!(label(&timeline, &row, false), row.speaker);
    }
}

#[test]
fn changing_channel_numbers_cannot_resolve_sequential_ties_or_hide_the_primary() {
    let line = turn(Some(System), "Guest", 0.0, 4.0);
    for (a, b, c) in [(0, 1, 2), (0, 2, 1), (2, 1, 0)] {
        let timeline = MeetingTimeline::separate(
            result(&[]),
            result(&[(a, 0.0, 2.0), (b, 1.0, 3.0), (c, 2.0, 4.0)]),
        );
        assert_eq!(label(&timeline, &line, false), line.speaker);
    }
    let timeline = MeetingTimeline::separate(
        result(&[]),
        result(&[(0, 0.0, 1.0), (1, 0.0, 1.5), (2, 0.0, 2.0), (6, 0.0, 4.0)]),
    );
    assert_eq!(
        label(&timeline, &line, false).as_deref(),
        Some("Speaker 2 + Speaker 3 + Speaker 7")
    );
}

#[test]
fn legacy_hints_do_not_restrict_tracks_or_vote_for_a_mixed_file_identity() {
    let dual = MeetingTimeline::separate(result(&[(0, 0.0, 2.0)]), result(&[(0, 1.0, 3.0)]));
    for (raw, start, end, expected) in [
        ("Guest", 0.0, 1.0, "You + Guest"),
        ("You", 2.0, 3.0, "You + Speaker 1"),
        ("Speaker 8", 1.0, 2.0, "You + Speaker 1"),
        ("", 1.0, 2.0, "You + Speaker 1"),
        ("You + Ada", 1.0, 2.0, "You + Ada"),
        ("Speaker Coach", 1.0, 2.0, "Speaker Coach"),
        ("Unknown", 0.0, 1.0, "Unknown"),
    ] {
        let mut row = turn(None, raw, start, end);
        for _ in 0..2 {
            row.speaker = label(&dual, &row, false);
            assert_eq!(row.speaker.as_deref(), Some(expected));
            assert_eq!(row.capture_source, None);
        }
    }
    let solo = MeetingTimeline::separate(result(&[(0, 0.0, 2.0)]), result(&[]));
    assert_eq!(
        label(&solo, &turn(None, "Guest", 0.0, 1.0), true).as_deref(),
        Some("You")
    );
    let remote = turn(Some(System), "Guest", 0.0, 1.0);
    assert_eq!(label(&solo, &remote, true), remote.speaker);
    let mut mixed = result(&[(0, 0.0, 2.0), (3, 1.0, 2.0)]);
    let raw = turn(None, "You", 0.0, 1.0);
    let unknown = MeetingTimeline::mixed(mixed.clone());
    assert_eq!(label(&unknown, &raw, false).as_deref(), Some("Speaker 1"));
    assert_eq!(label(&unknown, &remote, false), remote.speaker);
    mixed.user_speaker = Some(3);
    let matched = MeetingTimeline::mixed(mixed);
    assert_eq!(
        label(&matched, &turn(None, "", 1.0, 2.0), false).as_deref(),
        Some("You + Speaker 1")
    );
    assert_eq!(label(&matched, &remote, false), remote.speaker);
}

#[test]
fn mixed_and_solo_reruns_cannot_turn_known_system_words_into_local_speech() {
    let mixed = MeetingTimeline::mixed(result(&[(0, 0.0, 3.0)]));
    let solo = MeetingTimeline::separate(result(&[(0, 0.0, 3.0)]), result(&[]));
    for (timeline, solo) in [(&mixed, false), (&solo, true)] {
        for raw in [
            "",
            "You",
            "You + Alice",
            "Speaker 1 + YOU",
            "Mae (You)",
            "Mae (You) + Alice",
        ] {
            let mut row = turn(Some(System), raw, 0.0, 2.0);
            assert_eq!(label(timeline, &row, solo).as_deref(), Some("Guest"));
            row.speaker_edited = true;
            assert_eq!(label(timeline, &row, solo), row.speaker);
        }
        for raw in ["Guest", "Dana", "Speaker 6", "Speaker 1 + Speaker 2"] {
            let row = turn(Some(System), raw, 0.0, 2.0);
            assert_eq!(label(timeline, &row, solo), row.speaker);
        }
    }
}

#[test]
fn only_unambiguous_same_track_edits_can_extend_a_name() {
    let timeline = MeetingTimeline::separate(
        result(&[(0, 0.0, 20.0)]),
        result(&[(0, 0.0, 2.0), (4, 1.0, 3.0), (6, 4.0, 4.1)]),
    );
    let edited = |source, label, start, end| SpeakerTurn {
        speaker_edited: true,
        ..turn(source, label, start, end)
    };
    let system = Some(System);
    let rows = [
        edited(Some(Mic), "Local", 0.0, 1.0),
        edited(None, "Unclassified", 0.0, 1.0),
        edited(system, "You + Alice", 0.0, 1.0),
        edited(system, "Together", 1.0, 2.0),
        edited(system, "Too little evidence", 4.0, 6.0),
        turn(system, "Automatic", 0.0, 1.0),
        edited(system, "Ada", 0.0, 1.0),
    ];
    assert_eq!(
        timeline.matching_names(&rows, HashMap::new()).manual,
        HashMap::from([(0, "Ada".into())])
    );
    for row in rows.iter().filter(|row| row.speaker_edited) {
        assert_eq!(label(&timeline, row, false), row.speaker);
    }
    assert_eq!(
        label(&timeline, &rows[5], false).as_deref(),
        Some("Speaker 1")
    );
    for conflicting in [
        edited(system, "Bob", 0.0, 1.0),
        edited(system, "Ada", 2.0, 3.0),
        edited(system, "ADA", 2.0, 3.0),
    ] {
        let profiles = HashMap::from([(
            0,
            MatchedProfile {
                person_id: "p1".into(),
                name: "Casey".into(),
            },
        )]);
        let names =
            timeline.matching_names(&[edited(system, "Ada", 0.0, 1.0), conflicting], profiles);
        assert!(names.manual.is_empty());
        assert!(names.profiles.is_empty());
    }
}

#[test]
fn a_boundary_sliver_cannot_extend_a_manual_name_or_claim_a_profile() {
    let timeline = MeetingTimeline::separate(
        result(&[]),
        result(&[(0, 0.0, 1.05), (2, 2.0, 2.499), (2, 4.0, 4.5)]),
    );
    let manual = SpeakerTurn {
        speaker_edited: true,
        ..turn(Some(System), "Ada", 0.0, 1.0)
    };
    let profile = MatchedProfile {
        person_id: "p2".into(),
        name: "Bob".into(),
    };
    let mut names = timeline.matching_names(&[manual], HashMap::from([(2, profile.clone())]));
    for (start, end, expected) in [
        (1.0, 1.1, "Speaker 1"), // 50 ms
        (2.0, 3.0, "Speaker 3"), // under half
        (4.0, 5.0, "Bob"),       // exactly half
    ] {
        let line = turn(Some(System), "Guest", start, end);
        assert_eq!(
            timeline.label(&line, false, &mut names).as_deref(),
            Some(expected)
        );
        assert_eq!(names.used.contains(&profile), expected == "Bob");
    }
}

#[test]
fn profiles_cannot_resolve_ambiguous_channels_or_duplicate_a_manual_name() {
    let mut system = result(&[(0, 0.0, 1.0), (1, 1.0, 2.0), (2, 2.0, 3.0), (3, 3.0, 4.0)]);
    system.segments[3].overlapped = true;
    let timeline = MeetingTimeline::separate(result(&[]), system);
    let edited = |name, start| SpeakerTurn {
        speaker_edited: true,
        ..turn(Some(System), name, start, start + 1.0)
    };
    let rows = [edited("Ada", 0.0), edited("Bob", 3.0)];
    let sam = MatchedProfile {
        person_id: "p1".into(),
        name: "Sam".into(),
    };
    let profiles = HashMap::from([
        (
            0,
            MatchedProfile {
                person_id: "p2".into(),
                name: "Casey".into(),
            },
        ),
        (
            1,
            MatchedProfile {
                person_id: "p3".into(),
                name: "ADA".into(),
            },
        ),
        (2, sam.clone()),
        (3, sam),
    ]);
    let names = timeline.matching_names(&rows, profiles);
    assert_eq!(names.manual, HashMap::from([(0, "Ada".into())]));
    assert!(names.profiles.is_empty());
}

async fn database() -> sqlx::SqlitePool {
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await
        .unwrap();
    sqlx::migrate!("./migrations").run(&pool).await.unwrap();
    pool
}

fn saved_turn(track: CaptureSource, speaker: &str, start: f64, end: f64) -> TranscriptSegment {
    TranscriptSegment {
        id: "temporary-ui-id".into(),
        text: format!("  {speaker}: Yes! 世界\nSecond sentence. "),
        timestamp: "12:00:00".into(),
        audio_start_time: Some(start),
        audio_end_time: Some(end),
        duration: Some(end - start),
        speaker: (!speaker.is_empty()).then(|| speaker.to_owned()),
        speaker_edited: speaker.is_empty(),
        capture_source: Some(track),
        matched_person_id: None,
    }
}

async fn save(pool: &sqlx::SqlitePool, rows: &[TranscriptSegment]) -> String {
    TranscriptsRepository::save_transcript(
        pool,
        "Fixture",
        rows,
        None,
        Some("2026-10-01T12:00:00Z".parse().unwrap()),
        None,
    )
    .await
    .unwrap()
    .meeting_id
}

async fn read(pool: &sqlx::SqlitePool, id: &str) -> Vec<MeetingTranscript> {
    MeetingsRepository::get_meeting(pool, id)
        .await
        .unwrap()
        .unwrap()
        .transcripts
}

fn immutable_fields(rows: &[MeetingTranscript]) -> Vec<serde_json::Value> {
    rows.iter()
        .map(|row| {
            serde_json::json!([
                row.id,
                row.text,
                row.timestamp,
                row.audio_start_time,
                row.audio_end_time,
                row.duration,
                row.capture_source,
            ])
        })
        .collect()
}

#[tokio::test]
async fn dual_track_save_relabel_merge_reload_and_rerun_keep_each_word_on_its_track() {
    let pool = database().await;
    let mut original = [
        saved_turn(Mic, "You", 1.125, 3.125),
        saved_turn(System, "Guest", 1.125, 3.125),
        saved_turn(System, "Speaker 9", 3.125, 4.125),
        saved_turn(Mic, "Speaker 3", 4.125, 5.0),
        saved_turn(System, "Speaker 5", 4.125, 5.0),
        saved_turn(System, "Speaker 1", 5.125, 6.25),
        saved_turn(System, "Guest", 6.25, 7.0),
        saved_turn(System, "", 7.0, 8.0),
    ];
    original[1].text = original[0].text.clone();
    let id = save(&pool, &original).await;
    let before = read(&pool, &id).await;
    assert_eq!(before.len(), original.len());
    assert_ne!(before[0].id, before[1].id);
    for (line, event) in before.iter().zip(&original) {
        assert_eq!(line.text, event.text);
        assert_eq!(line.capture_source, event.capture_source);
    }
    assert_eq!(before[0].timestamp, "2026-10-01T12:00:01.125Z");
    for (old, new) in [
        ("You", "Local"),
        ("Speaker 9", "Dana"),
        ("Speaker 3", "Guest"),
    ] {
        PeopleRepository::rename_meeting_speaker(&pool, &id, old, new)
            .await
            .unwrap();
    }
    for (index, new) in [(4, "You"), (6, "Speaker 2")] {
        PeopleRepository::reassign_transcript_speaker(&pool, &id, &before[index].id, new)
            .await
            .unwrap();
    }

    let folder = tempfile::tempdir().unwrap();
    for (named, anonymous) in [(0, 6), (0, 6), (6, 0)] {
        let timeline = MeetingTimeline::separate(
            result(&[(0, 0.0, 8.0)]),
            result(&[(named, 1.125, 4.125), (anonymous, 4.125, 8.0)]),
        );
        let assignments = apply_labels(&pool, &id, timeline, HashMap::new(), false)
            .await
            .unwrap();
        let after = read(&pool, &id).await;
        assert_eq!(immutable_fields(&after), immutable_fields(&before));
        let generated = format!("Speaker {}", anonymous + 1);
        assert_eq!(
            after
                .iter()
                .map(|t| t.speaker.as_deref())
                .collect::<Vec<_>>(),
            [
                Some("Local"),
                Some("Dana"),
                Some("Dana"),
                Some("Guest"),
                Some("You"),
                Some(generated.as_str()),
                Some("Speaker 2"),
                None,
            ]
        );
        assert_eq!(
            after.iter().map(|t| t.speaker_edited).collect::<Vec<_>>(),
            [true, false, true, true, true, false, true, true]
        );
        assert_eq!(
            assignments,
            after
                .iter()
                .filter_map(|row| { Some((row.id.clone(), row.speaker.clone()?)) })
                .collect::<Vec<_>>()
        );
        let (page, count) =
            MeetingsRepository::get_meeting_transcripts_paginated(&pool, &id, 2, 0, None)
                .await
                .unwrap();
        assert_eq!(count, 8);
        let page: Vec<_> = page.into_iter().map(MeetingTranscript::from).collect();
        assert_eq!(serde_json::json!(page), serde_json::json!(&after[..2]));
        mirror_transcripts(&pool, &id, folder.path()).await.unwrap();
        let json: serde_json::Value =
            serde_json::from_slice(&std::fs::read(folder.path().join("transcripts.json")).unwrap())
                .unwrap();
        for (i, row) in after.iter().enumerate() {
            let disk = &json["segments"][i];
            assert_eq!(disk["id"], row.id);
            assert_eq!(disk["text"], row.text);
            assert_eq!(
                disk["capture_source"],
                serde_json::json!(row.capture_source)
            );
            assert_eq!(disk["speaker"], serde_json::json!(row.speaker));
            assert_eq!(disk["speaker_edited"], row.speaker_edited);
        }
    }
}

#[tokio::test]
async fn automatic_names_are_rechecked_when_the_next_pass_splits_a_channel() {
    let pool = database().await;
    let id = save(
        &pool,
        &[
            TranscriptSegment {
                speaker_edited: true,
                ..saved_turn(System, "Ada", 0.0, 1.0)
            },
            saved_turn(System, "Guest", 1.0, 2.0),
            TranscriptSegment {
                capture_source: None,
                ..saved_turn(System, "Legacy", 1.0, 2.0)
            },
        ],
    )
    .await;
    let before = read(&pool, &id).await;
    for (channel, expected) in [(0, "Ada"), (4, "Speaker 5"), (0, "Ada")] {
        let timeline = MeetingTimeline::separate(
            result(&[(0, 0.0, 2.0)]),
            result(&[(0, 0.0, 1.0), (channel, 1.0, 2.0)]),
        );
        apply_labels(&pool, &id, timeline, HashMap::new(), false)
            .await
            .unwrap();
        let after = read(&pool, &id).await;
        assert_eq!(immutable_fields(&after), immutable_fields(&before));
        assert_eq!(
            after
                .iter()
                .map(|r| (r.speaker.as_deref(), r.speaker_edited))
                .collect::<Vec<_>>(),
            [
                (Some("Ada"), true),
                (Some(expected), false),
                (Some("Legacy"), false)
            ]
        );
    }
}

#[tokio::test]
async fn live_save_needs_an_explicit_edit_or_the_actual_matching_system_profile() {
    let pool = database().await;
    sqlx::raw_sql(
        "INSERT INTO people(id, display_name, normalized_name, created_at, updated_at) VALUES
        ('p1','Dana','dana','now','now'), ('p2','Sam','sam','now','now');",
    )
    .execute(&pool)
    .await
    .unwrap();
    let acoustic = |track, name, id: &str| TranscriptSegment {
        matched_person_id: Some(id.to_owned()),
        ..saved_turn(track, name, 0.0, 1.0)
    };
    let mut legacy = acoustic(System, "Sam", "p2");
    legacy.capture_source = None;
    let stale = save(
        &pool,
        &[
            legacy,
            acoustic(Mic, "Dana", "p1"),
            acoustic(System, "Sam", "p1"),
            acoustic(System, "Sam", "deleted"),
            saved_turn(System, "Dana", 0.0, 1.0),
            saved_turn(System, "Unknown", 0.0, 1.0),
        ],
    )
    .await;
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM person_speakers WHERE meeting_id = ?")
            .bind(&stale)
            .fetch_one(&pool)
            .await
            .unwrap(),
        0
    );
    let manual = TranscriptSegment {
        speaker_edited: true,
        ..acoustic(System, "Sam", "p1")
    };
    let current = save(&pool, &[acoustic(System, "Dana", "p1"), manual]).await;
    let links: Vec<(String, String)> = sqlx::query_as(
        "SELECT person_id, speaker_label FROM person_speakers WHERE meeting_id = ? ORDER BY person_id",
    ).bind(&current).fetch_all(&pool).await.unwrap();
    assert_eq!(
        links,
        [("p1".into(), "Dana".into()), ("p2".into(), "Sam".into())]
    );
}

#[tokio::test]
async fn profile_link_uses_the_verified_match_and_skips_deleted_or_unused_profiles() {
    let pool = database().await;
    let id = save(
        &pool,
        &[
            saved_turn(Mic, "You", 0.0, 1.0),
            saved_turn(System, "Guest", 0.0, 1.0),
            saved_turn(System, "Guest", 1.0, 2.0),
        ],
    )
    .await;
    sqlx::raw_sql(
        "INSERT INTO people(id, display_name, normalized_name, created_at, updated_at) VALUES
        ('p1','Dana','dana','now','now'), ('p2','Sam','sam','now','now');",
    )
    .execute(&pool)
    .await
    .unwrap();
    let profile = |id: &str, name: &str| MatchedProfile {
        person_id: id.into(),
        name: name.into(),
    };
    let profiles = HashMap::from([
        (0, profile("p1", "Dana")),
        (1, profile("deleted", "Sam")),
        (2, profile("p2", "Sam")),
    ]);
    let timeline = MeetingTimeline::separate(
        result(&[(0, 0.0, 2.0)]),
        result(&[(0, 0.0, 1.0), (1, 1.0, 2.0), (2, 4.0, 5.0)]),
    );
    let saved = apply_labels(&pool, &id, timeline, profiles, false)
        .await
        .unwrap();
    assert_eq!(
        saved.iter().map(|pair| pair.1.as_str()).collect::<Vec<_>>(),
        ["You", "Dana", "Speaker 2"]
    );
    let linked: Vec<String> =
        sqlx::query_scalar("SELECT person_id FROM person_speakers WHERE meeting_id = ?")
            .bind(&id)
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(linked, ["p1"]);

    let other = save(&pool, &[saved_turn(System, "Guest", 0.0, 1.0)]).await;
    sqlx::query("INSERT INTO person_speakers (person_id, meeting_id, speaker_label) VALUES ('p2', ?, 'Dana')")
        .bind(&other).execute(&pool).await.unwrap();
    let timeline = MeetingTimeline::separate(result(&[]), result(&[(0, 0.0, 1.0)]));
    let profiles = HashMap::from([(0, profile("p1", "Dana"))]);
    let labels = apply_labels(&pool, &other, timeline, profiles, false)
        .await
        .unwrap();
    assert_eq!(labels[0].1, "Speaker 1");
    assert_eq!(
        sqlx::query_scalar::<_, String>(
            "SELECT person_id FROM person_speakers WHERE meeting_id = ?"
        )
        .bind(&other)
        .fetch_all(&pool)
        .await
        .unwrap(),
        ["p2"]
    );
}

#[tokio::test]
async fn rerun_unlinks_only_displaced_names_and_rolls_back_links_with_labels() {
    let pool = database().await;
    let id = save(
        &pool,
        &[
            saved_turn(System, "Dana + Bob", 0.0, 1.0),
            TranscriptSegment {
                speaker_edited: true,
                ..saved_turn(System, "Dana + Speaker 2", 1.0, 2.0)
            },
        ],
    )
    .await;
    PeopleRepository::rename_meeting_speaker(&pool, &id, "Bob", "Bob")
        .await
        .unwrap();
    let links =
        || {
            sqlx::query_scalar::<_, String>(
        "SELECT speaker_label FROM person_speakers WHERE meeting_id = ? ORDER BY speaker_label",
    ).bind(&id).fetch_all(&pool)
        };
    assert_eq!(links().await.unwrap(), ["Bob", "Dana"]);
    let timeline = || MeetingTimeline::separate(result(&[]), result(&[(2, 0.0, 2.0)]));
    let mut tx = pool.begin().await.unwrap();
    apply_labels_in_transaction(&mut tx, &id, timeline(), HashMap::new(), false)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(links().await.unwrap(), ["Bob", "Dana"]);
    assert_eq!(
        read(&pool, &id).await[0].speaker.as_deref(),
        Some("Dana + Bob")
    );
    apply_labels(&pool, &id, timeline(), HashMap::new(), false)
        .await
        .unwrap();
    assert_eq!(links().await.unwrap(), ["Dana"]);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM people")
            .fetch_one(&pool)
            .await
            .unwrap(),
        2
    );
}

#[tokio::test]
async fn label_reruns_preserve_text_timing_and_rollback_as_a_unit() {
    let pool = database().await;
    let rows = [
        saved_turn(System, "Guest", 1.25, 9.5),
        saved_turn(System, "Guest", 9.5, 12.0),
    ];
    let id = save(&pool, &rows).await;
    let other = save(&pool, &rows).await;
    let original = read(&pool, &id).await;
    let untouched = read(&pool, &other).await;
    sqlx::raw_sql(
        "CREATE TRIGGER forbid_second BEFORE UPDATE OF speaker ON transcripts
         WHEN NEW.audio_start_time = 9.5 BEGIN SELECT RAISE(ABORT, 'fixture'); END;",
    )
    .execute(&pool)
    .await
    .unwrap();
    let timeline = || MeetingTimeline::separate(result(&[]), result(&[(2, 0.0, 12.0)]));
    assert!(apply_labels(&pool, &id, timeline(), HashMap::new(), false)
        .await
        .is_err());
    let rolled_back = read(&pool, &id).await;
    assert_eq!(serde_json::json!(rolled_back), serde_json::json!(original));
    sqlx::query("DROP TRIGGER forbid_second")
        .execute(&pool)
        .await
        .unwrap();
    let saved = apply_labels(&pool, &id, timeline(), HashMap::new(), false)
        .await
        .unwrap();
    assert_eq!(saved.len(), 2);
    assert!(saved.iter().all(|(_, label)| label == "Speaker 3"));
    let other_after = read(&pool, &other).await;
    assert_eq!(serde_json::json!(untouched), serde_json::json!(other_after));
}

#[tokio::test]
async fn caller_owned_transaction_can_discard_the_entire_pass() {
    let pool = database().await;
    let id = save(&pool, &[saved_turn(System, "Guest", 0.0, 1.0)]).await;
    let original = read(&pool, &id).await;
    let timeline = MeetingTimeline::separate(result(&[]), result(&[(2, 0.0, 1.0)]));
    let mut tx = pool.begin().await.unwrap();
    let assignments = apply_labels_in_transaction(&mut tx, &id, timeline, HashMap::new(), false)
        .await
        .unwrap();
    assert_eq!(assignments[0].1, "Speaker 3");
    assert_eq!(
        speaker_turns(&mut tx, &id).await.unwrap()[0]
            .speaker
            .as_deref(),
        Some("Speaker 3")
    );
    tx.rollback().await.unwrap();
    let discarded = read(&pool, &id).await;
    assert_eq!(serde_json::json!(discarded), serde_json::json!(original));
    MeetingsRepository::delete_meeting(&pool, &id)
        .await
        .unwrap();
    let timeline = MeetingTimeline::separate(result(&[]), result(&[(2, 0.0, 1.0)]));
    assert!(apply_labels(&pool, &id, timeline, HashMap::new(), false)
        .await
        .is_err());
}
