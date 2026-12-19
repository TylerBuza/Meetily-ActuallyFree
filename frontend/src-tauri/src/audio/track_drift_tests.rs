//! Accelerated replay of the Windows timestamp conversion and mixer. The two
//! sources sample the same markers; positive lag means the mic copy is later.
use super::{AudioMixerRingBuffer, DeviceType};
use crate::audio::capture_worker::{capture_end_seconds, wasapi_callback_time};
use std::time::Duration;

// Same resolution as measure-track-drift.py; 37.375 ms is exactly 299 samples.
const RATE: usize = 8_000;
const FRAMES_PER_MS: usize = RATE / 1000;
const LAG: usize = 299;
const SECONDS: usize = 1_209;
const PROBES_MS: [usize; 9] = [
    1_000, 260_000, 261_000, 357_000, 358_250, 359_000, 610_000, 1_200_000, 1_208_000,
];
const SYSTEM_EVENTS_MS: [usize; 3] = [260_500, 358_000, 358_500];

struct Packet {
    read_at: Duration,
    end: f64,
    data: Vec<f32>,
}

fn packets(
    mic: bool,
    ppm: i32,
    gap_ms: usize,
    post_stamp_ms: [u64; 3],
) -> impl Iterator<Item = Packet> {
    let block = FRAMES_PER_MS * if mic { 8 } else { 10 };
    let rate = RATE as f64 * (1.0 + ppm as f64 / 1e6);
    let total = (SECONDS as f64 * rate).round() as usize;
    let mut previous_read = Duration::ZERO;
    let mut previous_callback = None;
    let mut marks = PROBES_MS
        .into_iter()
        .map(move |ms| (ms as f64 * rate / 1000.0).round() as usize + if mic { LAG } else { 0 })
        .peekable();
    (0..total).step_by(block).filter_map(move |first| {
        let frames = block.min(total - first);
        let ms = first / FRAMES_PER_MS;
        if !mic
            && SYSTEM_EVENTS_MS
                .iter()
                .any(|&t| (t - gap_ms..t).contains(&ms))
        {
            return None;
        }
        let capture = Duration::from_secs_f64(first as f64 / rate);
        // A delayed driver read is already reflected in the age of the first
        // captured sample, including on subsequent packets drained in a burst.
        let wait = if mic && ms % 10_000 == 4_000 { 200 } else { 0 };
        let callback = (Duration::from_secs_f64((first + frames) as f64 / rate)
            + Duration::from_millis(2 + wait))
        .max(previous_read + Duration::from_micros(1));
        // Separately delay the application *after* WASAPI sampled the QPC.
        let delay = SYSTEM_EVENTS_MS
            .iter()
            .position(|&t| !mic && ms == t)
            .map_or(0, |i| post_stamp_ms[i]);
        let read_at = callback + Duration::from_millis(delay);
        previous_read = read_at;
        let stamp = Duration::from_secs(86_400) + callback;
        let callback_at = wasapi_callback_time(&mut previous_callback, stamp, read_at, |a, b| {
            a.checked_sub(*b)
        });
        let end = capture_end_seconds(
            callback_at.as_secs_f64(),
            frames,
            1,
            RATE as u32,
            Some(callback - capture),
        );
        let mut data = vec![0.0; frames];
        if let Some(&mark) = marks.peek() {
            if mark < first + frames {
                data[mark - first] = if mic { 1.0 } else { -1.0 };
                marks.next();
            }
        }
        Some(Packet { read_at, end, data })
    })
}

fn replay(mic_ppm: i32, gap_ms: usize, post_stamp_ms: [u64; 3]) {
    let mut mic = packets(true, mic_ppm, 0, [0; 3]).peekable();
    let mut system = packets(false, 0, gap_ms, post_stamp_ms).peekable();
    let mut ring = AudioMixerRingBuffer::new(RATE as u32, true, true);
    let mut positions = [Vec::new(), Vec::new()];
    let mut output = 0;
    let mut collect = |(a, b): (Vec<f32>, Vec<f32>)| {
        assert_eq!(a.len(), b.len());
        for (lane, samples) in [&a, &b].into_iter().enumerate() {
            for (i, &sample) in samples.iter().enumerate() {
                if sample != 0.0 {
                    assert_eq!(sample, if lane == 0 { 1.0 } else { -1.0 });
                    positions[lane].push((output + i) as i64);
                }
            }
        }
        output += a.len();
    };
    loop {
        let (source, packet) = match (mic.peek(), system.peek()) {
            (None, None) => break,
            (Some(m), s) if s.map_or(true, |s| m.read_at <= s.read_at) => {
                (DeviceType::Microphone, mic.next().unwrap())
            }
            _ => (DeviceType::System, system.next().unwrap()),
        };
        assert!(!ring.needs_timeline_reset(&source, packet.data.len(), packet.end));
        ring.add_samples(source, packet.data, packet.end);
        while let Some(pair) = ring.extract_window() {
            collect(pair);
        }
        assert!(
            ring.mic_buffer.len().max(ring.system_buffer.len())
                < ring.max_buffer_size + ring.window_size_samples
        );
    }
    while let Some(pair) = ring.extract_remaining() {
        collect(pair);
    }
    let [mic, system] = positions;
    assert_eq!(mic.len(), PROBES_MS.len());
    assert_eq!(system.len(), PROBES_MS.len());
    let lags: Vec<_> = mic.iter().zip(&system).map(|(m, s)| m - s).collect();
    let expected = PROBES_MS
        .map(|ms| LAG as i64 + (ms as f64 * RATE as f64 * mic_ppm as f64 / 1e9).round() as i64);
    assert_eq!(
        lags, expected,
        "signed lag at 8 kHz, mic ppm={mic_ppm}, gap={gap_ms} ms"
    );
    assert_eq!(system, PROBES_MS.map(|ms| (ms * FRAMES_PER_MS) as i64));
    // The Stop tail extends both tracks to the longer source even under skew.
    let nominal = SECONDS * RATE;
    let extra = (nominal as f64 * mic_ppm.max(0) as f64 / 1e6).round() as usize;
    assert_eq!(output, nominal + extra);
    assert_eq!(ring.continuity.discarded, [0, 0]);
    assert_eq!(
        ring.continuity.padded,
        [0, (SYSTEM_EVENTS_MS.len() * gap_ms * FRAMES_PER_MS) as u64]
    );
}

#[test]
fn complete_packets_keep_their_positions_across_callback_stalls() {
    replay(0, 0, [8, 16, 34]);
    // Both reanchor paths: a missed window on an empty lane and a >100 ms gap.
    replay(0, 0, [65, 76, 84]);
    replay(0, 0, [120, 128, 146]);
}

#[test]
fn shorter_second_stall_cannot_turn_complete_packets_into_late_audio() {
    // Moving the anchor 24 ms back on the second stall used to discard 192
    // real system samples. Check the discard counts as well as marker times.
    replay(0, 0, [134, 110, 129]);
}

#[test]
fn real_gaps_keep_their_duration_without_extra_callback_delay() {
    // Delay is absolute on each return. The old reanchors added 8, 8, then
    // 18 ms beyond the real 200 ms gaps, delaying system audio by 34 ms total.
    replay(0, 200, [0; 3]);
    replay(0, 200, [8, 16, 34]);
}

#[test]
fn independent_device_rate_error_remains_visible_in_both_directions() {
    for ppm in [-100, 100] {
        replay(ppm, 0, [0; 3]);
    }
}
