use crate::error::{SafeError, SafeResult};

const MAX_RELATIVE_CHARS: usize = 4096;
const MAX_SEGMENT_CHARS: usize = 255;

fn is_windows_reserved(segment: &str) -> bool {
    let upper = segment.to_ascii_uppercase();
    let stem = upper.split('.').next().unwrap_or("");
    matches!(stem, "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.as_bytes()[3].is_ascii_digit()
            && stem.as_bytes()[3] != b'0')
}

/// Validates a relative workspace path and returns its normal, non-empty components.
/// The native layer accepts only forward-slash relative paths. It never resolves `..`.
pub fn validate_relative_path(relative: &str) -> SafeResult<Vec<String>> {
    if relative.is_empty() {
        return Err(SafeError::new("path.invalid", "Path must not be empty"));
    }
    if relative.len() > MAX_RELATIVE_CHARS {
        return Err(SafeError::new("path.invalid", "Path is too long"));
    }
    if relative.contains('\0') {
        return Err(SafeError::new("path.nul", "Path must not contain a NUL character"));
    }
    if relative.starts_with('/') || relative.starts_with('\\') {
        return Err(SafeError::new("path.absolute", "Absolute paths are not allowed"));
    }
    if relative.contains('\\') {
        return Err(SafeError::new("path.invalid", "Path must use forward slashes only"));
    }
    if relative.contains(':') {
        return Err(SafeError::new("path.invalid", "Path must not contain a colon"));
    }
    if relative.len() >= 2
        && relative.as_bytes()[0].is_ascii_alphabetic()
        && relative.as_bytes()[1] == b':'
    {
        return Err(SafeError::new("path.absolute", "Drive paths are not allowed"));
    }

    let mut segments = Vec::new();
    for segment in relative.split('/') {
        if segment.is_empty() {
            return Err(SafeError::new(
                "path.invalid",
                "Path must not contain an empty segment",
            ));
        }
        if segment == "." {
            continue;
        }
        if segment == ".." {
            return Err(SafeError::new(
                "path.traversal",
                "Path traversal with .. is not allowed",
            ));
        }
        if segment.chars().count() > MAX_SEGMENT_CHARS {
            return Err(SafeError::new("path.invalid", "Path segment is too long"));
        }
        if cfg!(windows) {
            if is_windows_reserved(segment) || segment.ends_with('.') || segment.ends_with(' ') {
                return Err(SafeError::new(
                    "path.invalid",
                    "Path contains a reserved Windows name",
                ));
            }
        }
        segments.push(segment.to_owned());
    }
    if segments.is_empty() {
        return Err(SafeError::new("path.invalid", "Path must point to a file"));
    }
    Ok(segments)
}

/// Validates one recovery file name. It must be a single safe component.
pub fn validate_recovery_name(name: &str) -> SafeResult<()> {
    if name.is_empty() || name.len() > 160 {
        return Err(SafeError::new(
            "recovery.invalid_name",
            "Recovery file name is invalid",
        ));
    }
    if name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0')
    {
        return Err(SafeError::new(
            "recovery.invalid_name",
            "Recovery file name is invalid",
        ));
    }
    if name.eq_ignore_ascii_case(".recovery.lock") {
        return Err(SafeError::new(
            "recovery.invalid_name",
            "The recovery lock is managed by the native gate",
        ));
    }
    if !name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        return Err(SafeError::new(
            "recovery.invalid_name",
            "Recovery file name is invalid",
        ));
    }
    Ok(())
}

/// Validates a recovery change id. It is used as a file-name prefix only.
pub fn validate_change_id(change_id: &str) -> SafeResult<()> {
    if change_id.is_empty() || change_id.len() > 128 {
        return Err(SafeError::new("recovery.invalid_id", "Change id is invalid"));
    }
    if !change_id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
    {
        return Err(SafeError::new("recovery.invalid_id", "Change id is invalid"));
    }
    Ok(())
}
