use crate::audio::recording_state::RecordingState;
use ringbuf::{
    traits::{Producer, Split},
    HeapCons, HeapProd, HeapRb,
};
use std::sync::Arc;

/// Producer owned by the Core Audio IO proc. Permission probes have no recording.
pub(super) struct TapQueue {
    producer: HeapProd<f32>,
    recording: Option<Arc<RecordingState>>,
}

impl TapQueue {
    pub(super) fn new(recording: Option<Arc<RecordingState>>) -> (Self, HeapCons<f32>) {
        let (producer, consumer) = HeapRb::new(1024 * 128).split();
        (
            Self {
                producer,
                recording,
            },
            consumer,
        )
    }

    // Only a recording tap can receive Stop. None means end of input, as
    // distinct from a full ring (Some(0)) or an independent permission probe.
    pub(super) fn push_packet(&mut self, data: &[f32], stopping: bool) -> Option<usize> {
        if stopping && self.recording.is_some() {
            return None;
        }
        Some(self.push(data))
    }

    fn push(&mut self, data: &[f32]) -> usize {
        // The poller can be a ring and a partial batch behind the IO proc.
        // Silence must occupy the same slots, without allocating in the callback.
        if self
            .recording
            .as_deref()
            .is_some_and(RecordingState::is_system_audio_muted)
        {
            self.producer
                .push_iter(std::iter::repeat(0.0).take(data.len()))
        } else {
            self.producer.push_slice(data)
        }
    }
}

#[cfg(test)]
mod queued_system_mute {
    use super::*;
    use crate::audio::recording_state::InitialMutes;
    use ringbuf::traits::Consumer;

    #[test]
    fn stop_retires_only_the_recorder_and_preserves_the_ring_and_partial_batch() {
        let state = RecordingState::new();
        state.start_recording().unwrap();
        let (mut tap, mut ring) = TapQueue::new(Some(state.clone()));
        let mut batch = [0.0; 1024];
        assert_eq!(tap.push_packet(&[0.25; 384], false), Some(384));
        assert_eq!(ring.pop_slice(&mut batch[..192]), 192);
        // The manager hasn't closed RecordingState yet; a slow mic teardown
        // must neither extend this batch nor discard the remaining 192 samples.
        assert!(state.is_recording());
        assert_eq!(tap.push_packet(&[0.75; 640], true), None);
        assert_eq!(ring.pop_slice(&mut batch[192..]), 192);
        assert_eq!(batch[..384], [0.25; 384]);
        assert_eq!(ring.try_pop(), None);
        let (mut probe, mut ring) = TapQueue::new(None);
        assert_eq!(probe.push_packet(&[0.5], true), Some(1));
        assert_eq!(ring.try_pop(), Some(0.5));
    }

    #[test]
    fn tap_preserves_startup_and_live_silence_across_partial_batches() {
        let state = RecordingState::new();
        state
            .start_recording_with_mutes(InitialMutes {
                microphone: true,
                system: true,
            })
            .unwrap();
        let (mut tap, mut ring) = TapQueue::new(Some(state.clone()));

        // Unmute with the first packet still in the ring. Later, unmute with
        // half a muted packet already in the poller's 1,024-sample batch.
        assert_eq!(tap.push(&[0.5; 384]), 384);
        state.set_system_audio_muted(false);
        tap.push(&[0.25; 640]);
        let mut batch = [0.0; 1024];
        assert_eq!(ring.pop_slice(&mut batch), batch.len());
        assert_eq!(batch[..384], [0.0; 384]);
        assert_eq!(batch[384..], [0.25; 640]);

        state.set_system_audio_muted(true);
        tap.push(&[0.5; 384]);
        assert_eq!(ring.pop_slice(&mut batch[..192]), 192);
        state.set_system_audio_muted(false);
        tap.push(&[-0.25; 640]);
        assert_eq!(ring.pop_slice(&mut batch[192..]), 832);
        assert_eq!(batch[..384], [0.0; 384]);
        assert_eq!(batch[384..], [-0.25; 640]);
        assert_eq!(ring.try_pop(), None);
    }

    #[test]
    fn tap_pressure_counts_silence_and_probe_stays_independent() {
        let state = RecordingState::new();
        state.set_system_audio_muted(true);
        let (mut tap, mut ring) = TapQueue::new(Some(state));
        assert_eq!(tap.push(&vec![0.5; 1024 * 128 + 1]), 1024 * 128);
        assert_eq!(tap.push(&[0.5]), 0);
        assert_eq!(ring.try_pop(), Some(0.0));
        let (mut probe, mut ring) = TapQueue::new(None);
        assert_eq!(probe.push(&[0.5]), 1);
        assert_eq!(ring.try_pop(), Some(0.5));
    }
}
