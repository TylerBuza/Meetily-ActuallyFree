//! The queue is process-local. Each accepted request owns one future, including
//! its unfinished segments. Only the owner of the running slot may do work.
//! Control requests change intent; the worker acknowledges them at a safe point
//! *after* giving up the batch model. No mutex is held across an await.

use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::{Mutex, MutexGuard};
use tokio::sync::watch;

const CAPACITY: usize = 32;
const HISTORY: usize = 32;
// A parked decoder may own a full meeting's PCM. Allow another meeting to
// advance past a paused one without letting 32 long recordings fill memory.
const RESIDENT_LIMIT: usize = 2;
const CANCELLED: &str = "Retranscription cancelled";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Queued,
    Running,
    Pausing,
    Paused,
    WaitingForRecording,
    Cancelling,
    Saving,
    Cancelled,
    Failed,
    Completed,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    Pause,
    Resume,
    Cancel,
    Dismiss,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    Manual,
    PostCall,
    SpeakersOnly,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub id: String,
    /// Relative order survives a dismissal, even for attempts that made no
    /// changes and therefore have no commit revision.
    pub admitted_revision: u64,
    pub meeting_id: String,
    pub title: String,
    pub post_call: bool,
    pub status: Status,
    pub progress: u8,
    pub message: String,
    pub transcript_saved: bool,
    /// Monotonic across attempts for the same meeting. Older history becoming
    /// visible again cannot replace an outstanding refresh after Dismiss.
    pub commit_revision: u64,
    pub warning: Option<String>,
    pub started: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub revision: u64,
    pub recording: bool,
    pub capacity: usize,
    pub resident_limit: usize,
    pub jobs: Vec<Job>,
}

struct Entry {
    job: Job,
    running: bool,
    paused: bool,
    cancel: bool,
    saving: bool,
    deleted: bool,
}

impl Entry {
    fn finished(&self) -> bool {
        matches!(
            self.job.status,
            Status::Cancelled | Status::Failed | Status::Completed
        )
    }

    fn status(&self, live: bool) -> Status {
        if self.finished() {
            self.job.status
        } else if self.saving {
            Status::Saving
        } else if self.cancel {
            Status::Cancelling
        } else if self.running && (self.paused || live) {
            Status::Pausing
        } else if self.paused {
            Status::Paused
        } else if live {
            Status::WaitingForRecording
        } else if self.running {
            Status::Running
        } else {
            Status::Queued
        }
    }

    fn cancel(&mut self) {
        self.cancel = true;
        // A parked job still owns its buffers and possibly a blocked decoder
        // process. Keep it resident until its worker actually unwinds.
        if !self.job.started {
            self.job.status = Status::Cancelled;
            self.job.message = cancellation_message(self.job.transcript_saved).into();
        }
    }
}

fn cancellation_message(saved: bool) -> &'static str {
    if saved {
        "Transcript saved. Speaker identification cancelled."
    } else {
        "Cancelled. Previous transcript kept."
    }
}

#[derive(Default)]
struct State {
    entries: VecDeque<Entry>,
    live: usize,
    revision: u64,
    closed: bool,
}

impl State {
    fn retire(&mut self, id: &str) {
        // History is ordered by completion. A paused job may be older than
        // the entire history when it resumes; never prune its terminal event.
        if let Some(index) = self
            .entries
            .iter()
            .position(|e| e.job.id == id && e.finished())
        {
            let entry = self.entries.remove(index).unwrap();
            self.entries.push_back(entry);
        }
        self.prune();
    }

    fn prune(&mut self) {
        self.entries
            .retain(|entry| !entry.deleted || !entry.finished());
        while self.entries.iter().filter(|e| e.finished()).count() > HISTORY {
            if let Some(index) = self.entries.iter().position(Entry::finished) {
                self.entries.remove(index);
            }
        }
    }

    fn find(&mut self, id: &str) -> Result<&mut Entry, String> {
        self.entries
            .iter_mut()
            .find(|e| e.job.id == id)
            .ok_or_else(|| "This job is no longer in the queue.".into())
    }
}

pub struct Queue {
    state: Mutex<State>,
    changed: watch::Sender<u64>,
}

impl Queue {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(State::default()),
            changed: watch::channel(0).0,
        }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn notify(&self, state: &mut State) {
        state.revision += 1;
        self.changed.send_replace(state.revision);
    }

    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.changed.subscribe()
    }

    pub fn snapshot(&self) -> Snapshot {
        let state = self.lock();
        let recording = state.live > 0;
        Snapshot {
            revision: state.revision,
            recording,
            capacity: CAPACITY,
            resident_limit: RESIDENT_LIMIT,
            jobs: state
                .entries
                .iter()
                .filter(|e| !e.deleted)
                .map(|entry| Job {
                    status: entry.status(recording),
                    ..entry.job.clone()
                })
                .collect(),
        }
    }

    pub fn active(&self, meeting_id: Option<&str>) -> bool {
        self.lock().entries.iter().any(|entry| {
            !entry.finished() && meeting_id.map_or(true, |meeting| entry.job.meeting_id == meeting)
        })
    }

    pub fn can_add(&self, meeting_id: &str) -> Result<(), String> {
        Self::check_admission(&self.lock(), meeting_id)
    }

    fn check_admission(state: &State, meeting_id: &str) -> Result<(), String> {
        if state.closed {
            return Err("Meetily is quitting.".into());
        }
        let pending = state.entries.iter().filter(|e| !e.finished());
        if pending.clone().any(|e| e.job.meeting_id == meeting_id) {
            return Err("This meeting is already in the retranscription queue.".into());
        }
        if pending.count() >= CAPACITY {
            return Err(format!(
                "The queue is full ({CAPACITY} meetings). Finish or cancel a job first."
            ));
        }
        Ok(())
    }

    pub(super) fn add(
        &self,
        id: String,
        meeting_id: String,
        title: String,
        kind: Kind,
    ) -> Result<(), String> {
        let mut state = self.lock();
        Self::check_admission(&state, &meeting_id)?;
        let admitted_revision = state.revision + 1;
        state.entries.push_back(Entry {
            job: Job {
                id,
                admitted_revision,
                meeting_id,
                title,
                post_call: kind != Kind::Manual,
                status: Status::Queued,
                progress: 0,
                message: "Waiting to start".into(),
                transcript_saved: kind == Kind::SpeakersOnly,
                commit_revision: 0,
                warning: None,
                started: false,
            },
            running: false,
            paused: false,
            cancel: false,
            saving: false,
            deleted: false,
        });
        self.notify(&mut state);
        Ok(())
    }

    pub fn control(&self, id: &str, action: Action) -> Result<(), String> {
        let mut state = self.lock();
        let entry = state.find(id)?;
        if matches!(action, Action::Dismiss) && entry.finished() {
            state.entries.retain(|e| e.job.id != id);
        } else {
            if entry.finished() || entry.cancel || entry.deleted {
                return Err("This job is already ending or has finished.".into());
            }
            if entry.saving {
                return Err("This job is already saving. Wait for it to finish.".into());
            }
            match action {
                Action::Pause => entry.paused = true,
                Action::Resume => entry.paused = false,
                Action::Cancel => entry.cancel(),
                Action::Dismiss => return Err("Cancel this job before dismissing it.".into()),
            }
        }
        state.retire(id);
        self.notify(&mut state);
        Ok(())
    }

    pub fn deleted(&self, meeting_id: &str) {
        let mut state = self.lock();
        for entry in &mut state.entries {
            if entry.job.meeting_id == meeting_id {
                entry.deleted = true;
                entry.cancel();
            }
        }
        state.prune();
        self.notify(&mut state);
    }

    pub fn close(&self) {
        let mut state = self.lock();
        state.closed = true;
        for entry in &mut state.entries {
            if !entry.finished() && !entry.saving {
                entry.cancel();
            }
        }
        self.notify(&mut state);
    }

    pub async fn drained(&self) {
        let mut changes = self.subscribe();
        while self.active(None) {
            if changes.changed().await.is_err() {
                return;
            }
        }
    }

    pub fn reserve_recording(&self) -> LiveReservation<'_> {
        let mut state = self.lock();
        state.live += 1;
        self.notify(&mut state);
        LiveReservation(self)
    }

    pub fn recording(&self) -> bool {
        self.lock().live > 0
    }

    pub fn closed(&self) -> bool {
        self.lock().closed
    }

    // Imports share the engine but have their own cancellation owner.
    pub fn wake_waiters(&self) {
        self.changed.send_modify(|_| {});
    }

    pub fn interrupted(&self, id: &str) -> bool {
        let mut state = self.lock();
        state.live > 0
            || state.closed
            || state.find(id).map_or(true, |entry| {
                entry.paused || entry.cancel || entry.finished() || !entry.running
            })
    }

    /// Releasing the running slot is an acknowledgement, never a request. A
    /// manually paused job keeps its place among waiting jobs but doesn't block
    /// the next ready one, and resuming it cannot interrupt another worker.
    fn try_turn(&self, id: &str) -> Result<bool, String> {
        let mut state = self.lock();
        let live = state.live > 0;
        if state.closed {
            return Err(CANCELLED.into());
        }
        let entry = state.find(id)?;
        if entry.cancel || entry.finished() {
            return Err(CANCELLED.into());
        }
        if live || entry.paused {
            if entry.running {
                entry.running = false;
                self.notify(&mut state);
            }
            return Ok(false);
        }
        if entry.running {
            return Ok(true);
        }
        if state.entries.iter().any(|e| e.running) {
            return Ok(false);
        }
        let full = state
            .entries
            .iter()
            .filter(|e| !e.finished() && e.job.started)
            .count()
            >= RESIDENT_LIMIT;
        if let Some(next) = state
            .entries
            .iter_mut()
            .find(|e| !e.finished() && !e.paused && !e.cancel && (!full || e.job.started))
        {
            if next.job.id == id {
                next.running = true;
                next.job.started = true;
                self.notify(&mut state);
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub async fn turn(&self, id: &str) -> Result<(), String> {
        // Subscribe before checking state: a failed Start or a quick Stop must
        // not strand a waiter between the check and its first await.
        let mut changes = self.subscribe();
        while !self.try_turn(id)? {
            changes.changed().await.map_err(|_| CANCELLED.to_owned())?;
        }
        Ok(())
    }

    /// Use only for cancellation-safe lock acquisition. Dropping a pending
    /// inference or database commit here would detach it from its owner.
    pub async fn acquire<T>(
        &self,
        id: &str,
        lock: impl std::future::Future<Output = T>,
    ) -> Option<T> {
        let mut changes = self.subscribe();
        tokio::pin!(lock);
        loop {
            if self.interrupted(id) {
                return None;
            }
            tokio::select! {
                guard = &mut lock => return (!self.interrupted(id)).then_some(guard),
                changed = changes.changed() => changed.ok()?,
            }
        }
    }

    pub fn progress(&self, id: &str, percent: u8, message: impl Into<String>) {
        let mut state = self.lock();
        if let Ok(entry) = state.find(id) {
            if entry.running && !entry.cancel && !entry.finished() {
                entry.job.progress = entry.job.progress.max(percent);
                entry.job.message = message.into();
                self.notify(&mut state);
            }
        }
    }

    /// The cancel check and point of no return are one mutex operation. If
    /// pause/recording won, the caller must drop the uncommitted transaction
    /// and all locks before parking and attempting the save again.
    pub fn claim_save(&self, id: &str) -> Result<bool, String> {
        let mut state = self.lock();
        let live = state.live > 0;
        let entry = state.find(id)?;
        if entry.cancel || entry.finished() || !entry.running || entry.saving {
            return Err(CANCELLED.into());
        }
        if live || entry.paused {
            return Ok(false);
        }
        entry.saving = true;
        self.notify(&mut state);
        Ok(true)
    }

    pub fn saved(&self, id: &str, warning: Option<String>) {
        let mut state = self.lock();
        let closed = state.closed;
        let revision = state.revision + 1;
        if let Ok(entry) = state.find(id) {
            if !entry.job.transcript_saved {
                entry.job.commit_revision = revision;
            }
            entry.job.transcript_saved = true;
            entry.job.warning = warning;
            if entry.job.post_call {
                entry.saving = false;
                entry.job.progress = 90;
                entry.job.message = "Transcript saved. Identifying speakers…".into();
                if closed {
                    entry.cancel();
                }
            }
            self.notify(&mut state);
        }
    }

    pub fn warning(&self, id: &str, warning: String) {
        let mut state = self.lock();
        if let Ok(entry) = state.find(id) {
            if entry.saving {
                entry.job.warning = Some(match entry.job.warning.take() {
                    Some(previous) => format!("{previous} {warning}"),
                    None => warning,
                });
                self.notify(&mut state);
            }
        }
    }

    pub fn finish(&self, id: &str, result: Result<(), String>) {
        let mut state = self.lock();
        let revision = state.revision + 1;
        let Ok(entry) = state.find(id) else { return };
        if entry.finished() {
            return;
        }
        entry.running = false;
        entry.saving = false;
        let job = &mut entry.job;
        if entry.cancel {
            job.status = Status::Cancelled;
            job.message = cancellation_message(job.transcript_saved).into();
        } else if let Err(error) = result {
            job.status = Status::Failed;
            job.message = if job.transcript_saved {
                format!("Transcript saved. Speaker identification failed: {error}")
            } else {
                format!("Previous transcript kept. {error}")
            };
        } else {
            job.status = Status::Completed;
            job.progress = 100;
            job.message = if job.post_call {
                job.commit_revision = revision;
                "Transcript and speaker labels updated."
            } else {
                "Transcript updated."
            }
            .into();
        }
        state.retire(id);
        self.notify(&mut state);
    }
}

/// Held from before waiting on the engine lock until failed startup or the
/// complete native Stop (including drain, model unload and audio save).
pub struct LiveReservation<'a>(&'a Queue);

impl Drop for LiveReservation<'_> {
    fn drop(&mut self) {
        let mut state = self.0.lock();
        state.live -= 1;
        self.0.notify(&mut state);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tokio::sync::{mpsc, oneshot};
    use tokio::time::{timeout, Duration};

    fn add(q: &Queue, id: &str, meeting: &str) {
        q.add(id.into(), meeting.into(), meeting.into(), Kind::Manual)
            .unwrap();
    }

    fn status(q: &Queue, id: &str) -> Status {
        q.snapshot()
            .jobs
            .into_iter()
            .find(|j| j.id == id)
            .unwrap()
            .status
    }

    #[tokio::test]
    async fn retranscription_queue_checkpoints_keep_segments_and_live_owns_drain() {
        let queue = Arc::new(Queue::new());
        add(&queue, "a", "first");
        add(&queue, "b", "second");
        let (started, mut starts) = mpsc::unbounded_channel();
        let (step, mut steps) = mpsc::unbounded_channel::<()>();
        let (parked, parked_rx) = oneshot::channel();
        let q = queue.clone();
        let worker = tokio::spawn(async move {
            let mut parked = Some(parked);
            let mut results = Vec::new();
            for segment in 0..3 {
                if q.interrupted("a") && segment > 0 {
                    assert!(!q.try_turn("a").unwrap());
                    parked.take().unwrap().send(()).unwrap();
                }
                q.turn("a").await.unwrap();
                starts_check(&q, "a");
                started.send(segment).unwrap();
                steps.recv().await.unwrap();
                results.push(segment);
                q.progress("a", 30 + segment, "segment done");
            }
            assert!(q.claim_save("a").unwrap());
            q.saved("a", None);
            q.finish("a", Ok(()));
            results
        });

        // The order of task polling is not the FIFO order.
        assert!(!queue.try_turn("b").unwrap());
        assert_eq!(starts.recv().await, Some(0));
        let recording = queue.reserve_recording();
        assert_eq!(status(&queue, "a"), Status::Pausing);
        step.send(()).unwrap();
        parked_rx.await.unwrap();
        assert_eq!(status(&queue, "a"), Status::WaitingForRecording);
        assert_eq!(queue.snapshot().jobs[0].progress, 30);
        assert!(!queue.try_turn("b").unwrap());
        let duplicate_or_failed_start = queue.reserve_recording();
        drop(duplicate_or_failed_start);
        assert!(starts.try_recv().is_err());
        assert!(!queue.try_turn("a").unwrap());
        drop(recording);
        assert_eq!(
            timeout(Duration::from_secs(1), starts.recv())
                .await
                .unwrap(),
            Some(1)
        );
        step.send(()).unwrap();
        assert_eq!(starts.recv().await, Some(2));
        step.send(()).unwrap();
        assert_eq!(worker.await.unwrap(), vec![0, 1, 2]);
        assert_eq!(status(&queue, "a"), Status::Completed);
        assert!(queue.try_turn("b").unwrap());
    }

    fn starts_check(q: &Queue, id: &str) {
        assert_eq!(status(q, id), Status::Running);
        assert_eq!(
            q.snapshot()
                .jobs
                .iter()
                .filter(|j| j.status == Status::Running)
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn retranscription_queue_manual_pause_survives_live_and_skips_without_reordering() {
        let q = Queue::new();
        add(&q, "a", "first");
        add(&q, "b", "second");
        add(&q, "c", "third");
        q.turn("a").await.unwrap();
        q.control("b", Action::Pause).unwrap();
        q.control("a", Action::Pause).unwrap();
        assert_eq!(status(&q, "a"), Status::Pausing);
        assert!(!q.try_turn("c").unwrap());
        assert!(!q.try_turn("a").unwrap());
        let recording = q.reserve_recording();
        assert_eq!(status(&q, "a"), Status::Paused);
        assert_eq!(status(&q, "b"), Status::Paused);
        assert_eq!(status(&q, "c"), Status::WaitingForRecording);
        drop(recording);
        assert_eq!(status(&q, "a"), Status::Paused);
        q.turn("c").await.unwrap();
        q.control("a", Action::Resume).unwrap();
        assert!(!q.try_turn("a").unwrap());
        q.finish("c", Err("model unavailable".into()));
        assert_eq!(status(&q, "c"), Status::Failed);
        q.turn("a").await.unwrap();
        starts_check(&q, "a");
        q.control("b", Action::Cancel).unwrap();
        assert_eq!(status(&q, "b"), Status::Cancelled);
        assert!(q.turn("b").await.is_err());
    }

    #[test]
    fn stale_meeting_cancellation_cannot_cancel_another_job() {
        let q = Queue::new();
        add(&q, "attempt-1", "same");
        assert!(q
            .add("other".into(), "same".into(), "same".into(), Kind::Manual)
            .is_err());
        q.control("attempt-1", Action::Cancel).unwrap();
        add(&q, "attempt-2", "same");
        assert!(q.control("attempt-1", Action::Cancel).is_err());
        assert!(q.try_turn("attempt-2").unwrap());
        q.progress("attempt-1", 99, "late");
        q.finish("attempt-1", Ok(()));
        assert_eq!(status(&q, "attempt-1"), Status::Cancelled);
        starts_check(&q, "attempt-2");
        q.control("attempt-2", Action::Cancel).unwrap();
        assert!(q.claim_save("attempt-2").is_err());
        assert_eq!(status(&q, "attempt-2"), Status::Cancelling);
        assert!(q.active(Some("same")));
        q.finish("attempt-2", Ok(()));
        assert!(!q.active(None));
    }

    #[test]
    fn retranscription_queue_publication_is_exclusive_and_control_does_not_lie() {
        let q = Queue::new();
        add(&q, "a", "first");
        assert!(q.try_turn("a").unwrap());
        let recording = q.reserve_recording();
        assert!(!q.claim_save("a").unwrap());
        drop(recording);
        assert!(q.claim_save("a").unwrap());
        assert!(q.claim_save("a").is_err());
        assert!(q.control("a", Action::Cancel).is_err());
        assert!(q.control("a", Action::Pause).is_err());
        q.saved("a", Some("sidecar unavailable".into()));
        q.finish("a", Ok(()));
        q.finish("a", Err("duplicate".into()));
        assert_eq!(status(&q, "a"), Status::Completed);
        assert!(q.snapshot().jobs[0].transcript_saved);
        q.control("a", Action::Dismiss).unwrap();
        assert!(q.snapshot().jobs.is_empty());
    }

    #[test]
    fn retranscription_queue_bounds_history_and_hides_deleted_meetings_until_release() {
        let q = Queue::new();
        for i in 0..(HISTORY + CAPACITY) {
            let name = i.to_string();
            add(&q, &name, &name);
            q.control(&name, Action::Cancel).unwrap();
        }
        for i in 0..CAPACITY {
            let name = format!("new-{i}");
            add(&q, &name, &name);
        }
        assert_eq!(q.snapshot().jobs.len(), HISTORY + CAPACITY);
        assert!(q.can_add("overflow").is_err());
        assert!(q.try_turn("new-0").unwrap());
        q.deleted("new-0");
        assert!(q.snapshot().jobs.iter().all(|j| j.meeting_id != "new-0"));
        assert!(!q.try_turn("new-1").unwrap());
        assert!(q.claim_save("new-0").is_err());
        q.finish("new-0", Ok(()));
        assert!(q.try_turn("new-1").unwrap());
        q.close();
        assert!(q.claim_save("new-1").is_err());
        assert!(q.try_turn("new-2").is_err());
        assert!(q.can_add("after-exit").is_err());
    }

    #[tokio::test]
    async fn retranscription_queue_releases_lock_waiters_and_bounds_parked_recordings() {
        let q = Queue::new();
        add(&q, "a", "first");
        add(&q, "b", "second");
        add(&q, "c", "third");
        for id in ["a", "b"] {
            q.turn(id).await.unwrap();
            let lock = tokio::sync::Mutex::new(());
            let guard = lock.lock().await;
            let waiter = q.acquire(id, lock.lock());
            tokio::pin!(waiter);
            tokio::select! {
                biased;
                _ = &mut waiter => panic!("lock already held"),
                _ = std::future::ready(()) => {}
            }
            q.control(id, Action::Pause).unwrap();
            assert!(timeout(Duration::from_secs(1), waiter)
                .await
                .unwrap()
                .is_none());
            assert!(!q.try_turn(id).unwrap());
            drop(guard);
        }
        assert!(!q.try_turn("c").unwrap());
        q.control("a", Action::Resume).unwrap();
        assert!(q.try_turn("a").unwrap());
        q.finish("a", Ok(()));
        assert!(q.try_turn("c").unwrap());
    }

    #[test]
    fn retranscription_queue_retains_late_completion_and_queued_speaker_retry_state() {
        let q = Queue::new();
        add(&q, "a", "first");
        q.control("a", Action::Pause).unwrap();
        for i in 0..HISTORY {
            let id = i.to_string();
            add(&q, &id, &id);
            q.control(&id, Action::Cancel).unwrap();
        }
        q.control("a", Action::Resume).unwrap();
        assert!(q.try_turn("a").unwrap());
        q.finish("a", Ok(()));
        assert_eq!(q.snapshot().jobs.len(), HISTORY);
        assert_eq!(status(&q, "a"), Status::Completed);
        q.add(
            "retry".into(),
            "first".into(),
            "first".into(),
            Kind::SpeakersOnly,
        )
        .unwrap();
        q.control("retry", Action::Cancel).unwrap();
        let snapshot = q.snapshot();
        let retry = snapshot.jobs.last().unwrap();
        assert!(retry.post_call && retry.transcript_saved);
        assert!(
            retry.admitted_revision
                > snapshot
                    .jobs
                    .iter()
                    .find(|job| job.id == "a")
                    .unwrap()
                    .admitted_revision
        );
        assert_eq!(retry.status, Status::Cancelled);
    }

    #[tokio::test]
    async fn retranscription_queue_exit_reaps_parked_workers_and_allows_a_claimed_save() {
        let q = Queue::new();
        for id in ["parked", "writing", "pending"] {
            add(&q, id, id);
        }
        q.turn("parked").await.unwrap();
        q.control("parked", Action::Pause).unwrap();
        assert!(!q.try_turn("parked").unwrap());
        q.turn("writing").await.unwrap();
        assert!(q.claim_save("writing").unwrap());
        q.close();
        assert_eq!(status(&q, "parked"), Status::Cancelling);
        assert_eq!(status(&q, "writing"), Status::Saving);
        assert_eq!(status(&q, "pending"), Status::Cancelled);
        assert!(q.turn("parked").await.is_err());
        assert!(q.claim_save("parked").is_err());
        q.finish("parked", Ok(()));
        assert_eq!(status(&q, "parked"), Status::Cancelled);
        assert!(q.active(None));
        q.saved("writing", None);
        q.finish("writing", Ok(()));
        timeout(Duration::from_secs(1), q.drained()).await.unwrap();
        assert_eq!(status(&q, "writing"), Status::Completed);
    }

    #[test]
    fn retranscription_queue_only_publishes_new_revisions_for_committed_text_and_labels() {
        let q = Queue::new();
        q.add("a".into(), "m".into(), "first".into(), Kind::PostCall)
            .unwrap();
        assert!(q.try_turn("a").unwrap());
        assert!(q.claim_save("a").unwrap());
        assert_eq!(q.snapshot().jobs[0].commit_revision, 0);
        q.saved("a", None);
        let text = q.snapshot().revision;
        assert_eq!(q.snapshot().jobs[0].commit_revision, text);
        q.finish("a", Err("unavailable".into()));
        assert_eq!(q.snapshot().jobs[0].commit_revision, text);
        q.add("b".into(), "m".into(), "retry".into(), Kind::SpeakersOnly)
            .unwrap();
        assert!(q.try_turn("b").unwrap());
        q.saved("b", None);
        assert_eq!(q.snapshot().jobs[1].commit_revision, 0);
        assert!(q.claim_save("b").unwrap());
        q.finish("b", Ok(()));
        let labels = q.snapshot();
        assert_eq!(labels.jobs[1].commit_revision, labels.revision);
        assert!(labels.revision > text);
        q.finish("b", Ok(()));
        assert_eq!(q.snapshot().revision, labels.revision);
    }

    #[test]
    fn retranscription_queue_speaker_failure_or_cancel_reports_committed_text() {
        for cancel in [false, true] {
            let q = Queue::new();
            q.add("a".into(), "a".into(), "first".into(), Kind::PostCall)
                .unwrap();
            assert!(q.try_turn("a").unwrap());
            assert!(q.claim_save("a").unwrap());
            q.saved("a", None);
            if cancel {
                q.control("a", Action::Cancel).unwrap();
            }
            q.finish("a", Err("speaker model unavailable".into()));
            let job = q.snapshot().jobs.remove(0);
            assert!(job.transcript_saved);
            assert!(job.message.starts_with("Transcript saved."));
            assert_eq!(
                job.status,
                if cancel {
                    Status::Cancelled
                } else {
                    Status::Failed
                }
            );
        }
    }
}
