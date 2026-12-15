//! Refresh a tracked result without assuming a particular JS host, transport or session.
use crate::{ChangeEvent, ReadSet};
use tokio::sync::broadcast::{Receiver, error::TryRecvError};

/// Outcome after checking changes committed while a snapshot was being evaluated.
#[derive(Debug, PartialEq, Eq)]
pub enum Refresh<T, E> {
    Retry,
    Unchanged,
    Changed(Result<T, E>),
}

/// State for one subscription. Register a change receiver **before** the first
/// read. While a query runs, queue changes in that receiver. Install the fresh
/// reads, drain queued changes into all subscriptions, then call `finish`.
/// Sessions, admission and retry limits remain the host's responsibility.
pub struct LiveQuery<T, E> {
    reads: ReadSet,
    last: Option<Result<T, E>>,
    pending: Option<Result<T, E>>,
    dirty: bool,
    uncertain: bool,
}

impl<T, E> Default for LiveQuery<T, E> {
    fn default() -> Self {
        Self {
            reads: ReadSet::new(),
            last: None,
            pending: None,
            dirty: true,
            uncertain: true,
        }
    }
}

impl<T, E> LiveQuery<T, E> {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn needs_refresh(&self) -> bool {
        self.dirty
    }

    /// None means the host cannot establish the affected rows, e.g. after lag
    /// or an authorization change. A failed query may have observed only a
    /// subset of its inputs, so its dependencies are conservative too.
    pub fn invalidate(&mut self, change: Option<&ChangeEvent>) {
        self.dirty |= self.uncertain || change.is_none_or(|event| self.reads.affected(event));
    }

    pub fn install(&mut self, reads: ReadSet, result: Result<T, E>) {
        self.dirty = false;
        self.uncertain = result.is_err();
        self.reads = reads;
        self.pending = Some(result);
    }
}

impl<T: PartialEq + Clone, E: PartialEq + Clone> LiveQuery<T, E> {
    pub fn finish(&mut self) -> Refresh<T, E> {
        let candidate = self.pending.take();
        if self.dirty {
            return Refresh::Retry;
        }
        let Some(result) = candidate else {
            return Refresh::Unchanged;
        };
        if self.last.as_ref() == Some(&result) {
            return Refresh::Unchanged;
        }
        self.last = Some(result.clone());
        Refresh::Changed(result)
    }
}

/// Bound the work even under a continuous stream of commits. Never retain an
/// unbounded history or treat lag as evidence that no dependency changed.
pub fn drain_changes(
    changes: &mut Receiver<ChangeEvent>,
    mut invalidate: impl FnMut(Option<&ChangeEvent>),
) {
    for _ in 0..crate::CHANGE_CAPACITY {
        match changes.try_recv() {
            Ok(change) => invalidate(Some(&change)),
            Err(TryRecvError::Lagged(_)) => invalidate(None),
            Err(TryRecvError::Empty | TryRecvError::Closed) => return,
        }
    }
    invalidate(None);
}
