use crate::error::{SafeError, SafeResult};

const MAX_RELATIVE_CHARS: usize = 4096;
const MAX_SEGMENT_CHARS: usize = 255;
const MAX_WINDOWS_UTF16_UNITS: usize = 32767;
const MAX_WINDOWS_SEGMENT_UNITS: usize = 255;

/// The role of an absolute directory path. It decides the error code for path-shape failures.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DirRole {
    WorkspaceRoot,
    RecoveryDir,
}

fn role_code(role: DirRole, root_code: &'static str, recovery_code: &'static str) -> &'static str {
    match role {
        DirRole::WorkspaceRoot => root_code,
        DirRole::RecoveryDir => recovery_code,
    }
}

fn is_windows_reserved(segment: &str) -> bool {
    let upper = segment.to_ascii_uppercase();
    let stem = upper.split('.').next().unwrap_or("");
    if matches!(
        stem,
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" | "CLOCK$"
    ) {
        return true;
    }
    let bytes = stem.as_bytes();
    bytes.len() == 4
        && (stem.starts_with("COM") || stem.starts_with("LPT"))
        && (b'1'..=b'9').contains(&bytes[3])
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
            return Err(SafeError::new("path.invalid", "Path must not contain an empty segment"));
        }
        if segment == "." {
            continue;
        }
        if segment == ".." {
            return Err(SafeError::new("path.traversal", "Path traversal with .. is not allowed"));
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
        return Err(SafeError::new("recovery.invalid_name", "Recovery file name is invalid"));
    }
    if name == "." || name == ".." || name.contains('/') || name.contains('\\') || name.contains('\0')
    {
        return Err(SafeError::new("recovery.invalid_name", "Recovery file name is invalid"));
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
        return Err(SafeError::new("recovery.invalid_name", "Recovery file name is invalid"));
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

/// Pure textual checks for a Windows local absolute directory path. No OS API is called.
/// Returns the drive root (`X:\\`) after all textual rules pass.
pub fn validate_windows_local_abs_dir_text(path: &str, role: DirRole) -> SafeResult<String> {
    // 1. NUL, empty, or UTF-16 length limit.
    if path.is_empty() || path.contains('\0') || path.encode_utf16().count() > MAX_WINDOWS_UTF16_UNITS
    {
        return Err(SafeError::new("path.invalid", "Path is invalid or too long"));
    }
    // 2. Any leading backslash (single, double, \\?\, \\.\) is a UNC/device path.
    if path.starts_with('\\') {
        return Err(SafeError::new(
            "path.unc",
            "UNC, extended-length and device paths are not allowed",
        ));
    }
    // 3. Leading forward slash.
    if path.starts_with('/') {
        return Err(SafeError::new(
            role_code(role, "path.absolute", "recovery.invalid_dir"),
            "Path must use the local drive form X:\\",
        ));
    }
    // 4. Exact local drive shape [A-Za-z]:\ is required.
    let bytes = path.as_bytes();
    if bytes.len() < 3
        || !bytes[0].is_ascii_alphabetic()
        || bytes[1] != b':'
        || bytes[2] != b'\\'
    {
        return Err(SafeError::new(
            role_code(role, "path.absolute", "recovery.invalid_dir"),
            "Path must be an absolute local drive path of the form X:\\",
        ));
    }
    let drive = (bytes[0] as char).to_ascii_uppercase();
    // 5. No forward slash after the drive separator.
    if path[3..].contains('/') {
        return Err(SafeError::new("path.invalid", "Path must use backslashes only"));
    }
    // 6. Components after X:\.
    let rest = &path[3..];
    if !rest.is_empty() {
        for segment in rest.split('\\') {
            if segment.is_empty() {
                return Err(SafeError::new(
                    "path.invalid",
                    "Path must not contain an empty component",
                ));
            }
            if segment == "." || segment == ".." {
                return Err(SafeError::new(
                    "path.invalid",
                    "Path must not contain . or .. components",
                ));
            }
            if segment.encode_utf16().count() > MAX_WINDOWS_SEGMENT_UNITS {
                return Err(SafeError::new("path.invalid", "Path component is too long"));
            }
            if segment.contains(':') {
                return Err(SafeError::new("path.invalid", "Path must not contain a colon"));
            }
            if segment.chars().any(|c| (c as u32) < 0x20) {
                return Err(SafeError::new(
                    "path.invalid",
                    "Path must not contain control characters",
                ));
            }
            if segment.ends_with('.') || segment.ends_with(' ') {
                return Err(SafeError::new(
                    "path.invalid",
                    "Path component must not end with a dot or a space",
                ));
            }
            if is_windows_reserved(segment) {
                return Err(SafeError::new(
                    "path.invalid",
                    "Path contains a reserved Windows device name",
                ));
            }
        }
    }
    Ok(format!("{}:\\", drive))
}

/// Applies the drive-type rule (rule 7) with an injected lookup. Production code passes the
/// result of GetDriveTypeW; unit tests pass fixed values.
pub fn check_windows_drive_type(
    drive_root: &str,
    role: DirRole,
    drive_type: Option<u32>,
) -> SafeResult<()> {
    let _ = drive_root;
    match drive_type {
        Some(2) | Some(3) => Ok(()),
        _ => Err(SafeError::new(
            role_code(role, "workspace.root_invalid", "recovery.invalid_dir"),
            "Path must be on a fixed or removable local drive",
        )),
    }
}

/// Runs the textual rules then the injected drive-type check.
pub fn validate_windows_local_abs_dir_with_drive_type<F>(
    path: &str,
    role: DirRole,
    drive_type_of: F,
) -> SafeResult<()>
where
    F: FnOnce(&str) -> Option<u32>,
{
    let drive_root = validate_windows_local_abs_dir_text(path, role)?;
    check_windows_drive_type(&drive_root, role, drive_type_of(&drive_root))
}

/// Pure rule check for a Windows local absolute directory: rules 1 to 6 only.
/// The drive-type rule is applied separately with `check_windows_drive_type`.
pub fn validate_windows_local_abs_dir(path: &str, role: DirRole) -> SafeResult<()> {
    validate_windows_local_abs_dir_text(path, role).map(|_| ())
}

/// Unix absolute-directory textual check. Rejects relative paths and any `..` component
/// before any open/mkdir call.
pub fn validate_unix_abs_dir(path: &str, role: DirRole) -> SafeResult<()> {
    let code = role_code(role, "workspace.root_invalid", "recovery.invalid_dir");
    if path.is_empty() || path.contains('\0') || !path.starts_with('/') {
        return Err(SafeError::new(code, "Path must be an absolute path"));
    }
    if path.split('/').any(|segment| segment == "..") {
        return Err(SafeError::new(
            code,
            "Path must not contain a .. component",
        ));
    }
    Ok(())
}
