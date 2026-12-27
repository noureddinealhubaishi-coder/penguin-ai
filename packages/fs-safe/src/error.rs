use napi::Status;

#[derive(Debug, Clone)]
pub struct SafeError {
    pub code: &'static str,
    pub message: String,
}

impl SafeError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn into_napi(self) -> napi::Error {
        napi::Error::new(Status::GenericFailure, format!("{}: {}", self.code, self.message))
    }
}

pub type SafeResult<T> = Result<T, SafeError>;

/// Result of a cleanup attempt. Every failure or identity mismatch must be reported to the
/// caller; cleanup never reports success while residue may remain or another file was changed.
#[derive(Debug, Clone)]
pub enum CleanupStatus {
    Ok,
    Failed(String),
    SkippedChanged,
}

impl CleanupStatus {
    pub fn is_ok(&self) -> bool {
        matches!(self, CleanupStatus::Ok)
    }

    pub fn merge(self, other: CleanupStatus) -> CleanupStatus {
        match (self, other) {
            (CleanupStatus::Ok, CleanupStatus::Ok) => CleanupStatus::Ok,
            (CleanupStatus::Failed(a), CleanupStatus::Failed(b)) => {
                CleanupStatus::Failed(format!("{}; {}", a, b))
            }
            (CleanupStatus::Failed(a), _) | (_, CleanupStatus::Failed(a)) => {
                CleanupStatus::Failed(a)
            }
            _ => CleanupStatus::SkippedChanged,
        }
    }
}

/// Converts a cleanup outcome plus the original error into the error the caller receives.
/// - Ok keeps the original error unchanged.
/// - Failed returns `cleanup.failed` and includes the original error code in the message.
/// - SkippedChanged returns `cleanup.skipped_changed`; the changed file was not removed.
pub fn attach_cleanup(status: CleanupStatus, original: SafeError) -> SafeError {
    match status {
        CleanupStatus::Ok => original,
        CleanupStatus::Failed(detail) => SafeError::new(
            "cleanup.failed",
            format!(
                "cleanup failed while handling {} ({}): {}",
                original.code, original.message, detail
            ),
        ),
        CleanupStatus::SkippedChanged => SafeError::new(
            "cleanup.skipped_changed",
            format!(
                "cleanup skipped because the file identity changed while handling {}: {}",
                original.code, original.message
            ),
        ),
    }
}
