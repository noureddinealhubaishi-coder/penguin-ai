#[macro_use]
extern crate napi_derive;

mod error;
mod hooks;
mod model;
mod path;

#[cfg(unix)]
mod unix;
#[cfg(unix)]
use unix as platform;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows as platform;

use error::SafeError;
use model::{Capability, FileInfo, RecoveryUsage};
use napi::bindgen_prelude::Buffer;
use napi::JsFunction;

/// A held exclusive recovery gate. The OS lock is released when `release` is called or when
/// the object is dropped. The lock file itself is never replaced or deleted.
#[napi]
pub struct RecoveryGate {
    inner: Option<platform::RecoveryGateInner>,
}

#[napi]
impl RecoveryGate {
    #[napi]
    pub fn release(&mut self) {
        if let Some(inner) = self.inner.take() {
            drop(inner);
        }
    }
}

#[napi]
pub fn probe(root: String, recovery_dir: String) -> napi::Result<Capability> {
    platform::probe(&root, &recovery_dir).map_err(SafeError::into_napi)
}

#[napi]
pub fn read_file(root: String, relative_path: String, max_bytes: Option<u32>) -> napi::Result<FileInfo> {
    let limit = max_bytes.unwrap_or(256 * 1024) as usize;
    platform::read_file(&root, &relative_path, limit).map_err(SafeError::into_napi)
}

#[napi]
pub fn inspect_file(root: String, relative_path: String) -> napi::Result<FileInfo> {
    platform::inspect_file(&root, &relative_path).map_err(SafeError::into_napi)
}

#[napi]
pub fn create_file(
    root: String,
    relative_path: String,
    content: String,
    mode: Option<u32>,
) -> napi::Result<FileInfo> {
    platform::create_file(&root, &relative_path, content.as_bytes(), mode.unwrap_or(0o600))
        .map_err(SafeError::into_napi)
}

#[napi]
pub fn edit_file(
    root: String,
    relative_path: String,
    content: String,
    expected_hash: String,
) -> napi::Result<FileInfo> {
    platform::edit_file(&root, &relative_path, content.as_bytes(), &expected_hash)
        .map_err(SafeError::into_napi)
}

#[napi]
pub fn delete_file(root: String, relative_path: String, expected_hash: String) -> napi::Result<bool> {
    platform::delete_file(&root, &relative_path, &expected_hash).map_err(SafeError::into_napi)
}

#[napi]
pub fn acquire_recovery_gate(recovery_dir: String) -> napi::Result<RecoveryGate> {
    let inner = platform::acquire_recovery_gate(&recovery_dir).map_err(SafeError::into_napi)?;
    Ok(RecoveryGate { inner: Some(inner) })
}

#[napi]
pub fn claim_recovering(recovery_dir: String, change_id: String) -> napi::Result<()> {
    platform::claim_recovering(&recovery_dir, &change_id).map_err(SafeError::into_napi)
}

#[napi]
pub fn write_recovery_file(
    recovery_dir: String,
    name: String,
    data: Buffer,
    mode: Option<u32>,
) -> napi::Result<FileInfo> {
    platform::write_recovery_file(recovery_dir.as_str(), &name, data.as_ref(), mode.unwrap_or(0o600))
        .map_err(SafeError::into_napi)
}

/// Keeps the durable stages and the failed stage in the message. When cleanup of the failed
/// stage reports `cleanup.failed` or `cleanup.skipped_changed`, that code is returned in the
/// error code instead of being hidden inside `recovery.partial`.
fn partial_stage_error(completed: &[&str], failed_stage: &str, error: SafeError) -> napi::Error {
    let code = match error.code {
        "cleanup.failed" | "cleanup.skipped_changed" => error.code,
        _ => "recovery.partial",
    };
    SafeError::new(
        code,
        format!(
            "recovery.partial: durable stages [{}]; {} failed with {}: {}",
            completed.join(", "),
            failed_stage,
            error.code,
            error.message
        ),
    )
    .into_napi()
}

/// Writes the snapshot, prepared and attempting recovery files in that order, each durably
/// flushed, and only then invokes the JavaScript callback. A failure at any step returns
/// before the callback is called, so no workspace write can run without durable attempting.
/// A stage that already succeeded stays on disk and is named in a `recovery.partial` error.
#[napi]
pub fn after_durable_attempting(
    recovery_dir: String,
    change_id: String,
    snapshot: Buffer,
    prepared: Buffer,
    attempting: Buffer,
    callback: JsFunction,
) -> napi::Result<()> {
    let prefix = change_id.as_str();
    path::validate_change_id(prefix).map_err(SafeError::into_napi)?;
    // One gate covers all three durable stages and the callback on this thread.
    let _gate = platform::acquire_recovery_gate(&recovery_dir).map_err(SafeError::into_napi)?;
    let mut completed: Vec<&str> = Vec::new();

    match platform::write_recovery_stage(
        &recovery_dir,
        &format!("{prefix}.snapshot"),
        snapshot.as_ref(),
        0o600,
    ) {
        Ok(_) => completed.push("snapshot"),
        Err(stage) => return Err(stage.error.into_napi()),
    }

    match platform::write_recovery_stage(
        &recovery_dir,
        &format!("{prefix}.prepared"),
        prepared.as_ref(),
        0o600,
    ) {
        Ok(_) => completed.push("prepared"),
        Err(stage) => return Err(partial_stage_error(&completed, "prepared", stage.error)),
    }

    match platform::write_recovery_stage(
        &recovery_dir,
        &format!("{prefix}.attempting"),
        attempting.as_ref(),
        0o600,
    ) {
        Ok(_) => completed.push("attempting"),
        Err(stage) => {
            if stage.file_flush {
                return Err(stage.error.into_napi());
            }
            return Err(partial_stage_error(&completed, "attempting", stage.error));
        }
    }

    callback.call_without_args(None)?;
    Ok(())
}

#[napi]
pub fn recovery_usage(recovery_dir: String) -> napi::Result<RecoveryUsage> {
    platform::recovery_usage(&recovery_dir).map_err(SafeError::into_napi)
}

#[napi]
pub fn recovery_cap_bytes() -> i64 {
    64 * 1024 * 1024
}

/// Test-only unit hook for P18/P19: validates the Windows path rules with an injected drive
/// type (null means the lookup failed). It is compiled only with the `test-hooks` feature.
#[cfg(feature = "test-hooks")]
#[napi]
pub fn test_validate_windows_local_abs_dir(
    path: String,
    role: String,
    drive_type: Option<i32>,
) -> napi::Result<()> {
    let dir_role = match role.as_str() {
        "workspace" | "root" => path::DirRole::WorkspaceRoot,
        "recovery" => path::DirRole::RecoveryDir,
        _ => return Err(SafeError::new("path.invalid", "Unknown directory role").into_napi()),
    };
    let injected = drive_type.map(|value| value as u32);
    path::validate_windows_local_abs_dir_with_drive_type(&path, dir_role, |_| injected)
        .map_err(SafeError::into_napi)
}
