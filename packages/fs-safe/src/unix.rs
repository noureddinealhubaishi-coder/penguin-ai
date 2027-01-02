use crate::error::{attach_cleanup, CleanupStatus, SafeError, SafeResult};
use crate::hooks;
use crate::model::{Capability, FileInfo, RecoveryUsage};
use crate::path::{
    validate_change_id, validate_recovery_name, validate_relative_path, validate_unix_abs_dir,
    DirRole,
};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::ffi::{CStr, CString};
use std::os::fd::RawFd;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::thread::ThreadId;
use std::time::{SystemTime, UNIX_EPOCH};

const O_NOFOLLOW: libc::c_int = libc::O_NOFOLLOW;
const O_CLOEXEC: libc::c_int = libc::O_CLOEXEC;
const RECOVERY_CAP: u64 = 64 * 1024 * 1024;
const TEMP_PREFIX: &str = ".penguin-fs-tmp-";
static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
struct GateKey {
    dev: u64,
    ino: u64,
}

struct GateLock {
    dir: Option<DirFd>,
    lock_fd: RawFd,
}

impl GateLock {
    fn release(&mut self) -> Result<(), ()> {
        let mut failed = hooks::enabled("PENGUIN_FS_SAFE_TEST_FAIL_LOCK_RELEASE");
        let fd = self.lock_fd;
        self.lock_fd = -1;
        if fd >= 0 {
            if unsafe { libc::flock(fd, libc::LOCK_UN) } != 0 {
                failed = true;
            }
            if unsafe { libc::close(fd) } != 0 {
                failed = true;
            }
        }
        let _ = self.dir.take();
        if failed {
            Err(())
        } else {
            Ok(())
        }
    }
}

impl Drop for GateLock {
    fn drop(&mut self) {
        let _ = self.release();
    }
}

struct GateEntry {
    owner_thread: ThreadId,
    depth: u32,
    lock: GateLock,
}

struct GateState {
    entries: HashMap<GateKey, GateEntry>,
    poisoned: HashSet<GateKey>,
}

fn lock_gate_state() -> MutexGuard<'static, GateState> {
    static STATE: OnceLock<Mutex<GateState>> = OnceLock::new();
    let state = STATE.get_or_init(|| {
        Mutex::new(GateState {
            entries: HashMap::new(),
            poisoned: HashSet::new(),
        })
    });
    state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub struct RecoveryGateInner {
    key: GateKey,
}

impl Drop for RecoveryGateInner {
    fn drop(&mut self) {
        release_gate_key(self.key);
    }
}

fn release_gate_key(key: GateKey) {
    let mut state = lock_gate_state();
    let remove = match state.entries.get_mut(&key) {
        Some(entry) => {
            if entry.depth > 1 {
                entry.depth -= 1;
                false
            } else {
                true
            }
        }
        None => false,
    };
    if !remove {
        return;
    }
    let mut entry = match state.entries.remove(&key) {
        Some(entry) => entry,
        None => return,
    };
    if entry.lock.release().is_err() {
        state.poisoned.insert(key);
    }
}

fn discard_gate_open(fd: RawFd, dir: DirFd) {
    unsafe {
        libc::close(fd);
    }
    drop(dir);
}

struct DirFd(RawFd);

impl Drop for DirFd {
    fn drop(&mut self) {
        if self.0 >= 0 {
            unsafe {
                libc::close(self.0);
            }
        }
    }
}

struct RawInfo {
    info: FileInfo,
}

pub struct StageError {
    pub error: SafeError,
    pub file_flush: bool,
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn cstring(value: &str, code: &'static str) -> SafeResult<CString> {
    CString::new(value).map_err(|_| SafeError::new(code, "Path contains a NUL byte"))
}

fn last_errno() -> i32 {
    std::io::Error::last_os_error().raw_os_error().unwrap_or(libc::EIO)
}

fn injected_flush_failure() -> bool {
    hooks::enabled("PENGUIN_FS_SAFE_TEST_FAIL_DIRECTORY_FLUSH")
}

fn fsync_file(fd: RawFd) -> SafeResult<()> {
    if unsafe { libc::fsync(fd) } != 0 {
        return Err(SafeError::new(
            "flush.failed",
            "The file could not be flushed to disk",
        ));
    }
    Ok(())
}

fn flush_directory(fd: RawFd) -> SafeResult<()> {
    if injected_flush_failure() {
        return Err(SafeError::new("flush.failed", "Directory flush failed"));
    }
    if unsafe { libc::fsync(fd) } != 0 {
        return Err(SafeError::new(
            "flush.failed",
            "The directory could not be flushed to disk",
        ));
    }
    Ok(())
}

fn flush_created_dir(fd: RawFd, injected: bool) -> SafeResult<()> {
    if injected {
        return Err(SafeError::new(
            "flush.failed",
            "Parent directory flush failed (injected)",
        ));
    }
    if unsafe { libc::fsync(fd) } != 0 {
        return Err(SafeError::new(
            "flush.failed",
            "The directory could not be flushed to disk",
        ));
    }
    Ok(())
}

fn close_fd_checked(fd: RawFd) -> CleanupStatus {
    if fd < 0 {
        return CleanupStatus::Ok;
    }
    if hooks::value("PENGUIN_FS_SAFE_TEST_FAIL_CLEANUP").as_deref() == Some("1") {
        unsafe {
            libc::close(fd);
        }
        return CleanupStatus::Failed("close: injected cleanup failure".to_owned());
    }
    if unsafe { libc::close(fd) } == 0 {
        CleanupStatus::Ok
    } else {
        CleanupStatus::Failed(format!("close: errno {}", last_errno()))
    }
}

fn remove_beneath(parent: RawFd, name: &str) -> CleanupStatus {
    if let Some(value) = hooks::value("PENGUIN_FS_SAFE_TEST_FAIL_CLEANUP") {
        if value == "1" || name.ends_with(&value) {
            return CleanupStatus::Failed("unlinkat: injected cleanup failure".to_owned());
        }
    }
    match CString::new(name) {
        Ok(cname) => {
            if unsafe { libc::unlinkat(parent, cname.as_ptr(), 0) } == 0 {
                CleanupStatus::Ok
            } else {
                let errno = last_errno();
                if errno == libc::ENOENT {
                    CleanupStatus::Ok
                } else {
                    CleanupStatus::Failed(format!("unlinkat: errno {}", errno))
                }
            }
        }
        Err(_) => CleanupStatus::Failed("unlinkat: invalid name".to_owned()),
    }
}

/// Removes a file beneath `parent` by name only when its current identity (dev + ino) matches
/// the identity recorded when we created it. On every exit path the Drop implementation tries
/// to clean up; explicit callers get the real cleanup status.
struct CleanupGuard {
    parent: RawFd,
    name: String,
    identity: Option<(u64, u64)>,
    armed: bool,
}

impl CleanupGuard {
    fn new(parent: RawFd, name: &str) -> Self {
        Self {
            parent,
            name: name.to_owned(),
            identity: None,
            armed: true,
        }
    }

    fn adopt(&mut self, fd: RawFd) -> bool {
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(fd, &mut st) } != 0 {
            return false;
        }
        self.identity = Some((st.st_dev as u64, st.st_ino as u64));
        true
    }

    fn disarm(&mut self) {
        self.armed = false;
    }

    fn cleanup(&mut self) -> CleanupStatus {
        if !self.armed {
            return CleanupStatus::Ok;
        }
        self.armed = false;
        let cname = match CString::new(self.name.as_str()) {
            Ok(value) => value,
            Err(_) => return CleanupStatus::Failed("invalid cleanup name".to_owned()),
        };
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstatat(self.parent, cname.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) }
            != 0
        {
            let errno = last_errno();
            if errno == libc::ENOENT {
                return CleanupStatus::Ok;
            }
            return CleanupStatus::Failed(format!("fstatat: errno {}", errno));
        }
        let current = (st.st_dev as u64, st.st_ino as u64);
        match self.identity {
            Some(identity) if identity == current => remove_beneath(self.parent, &self.name),
            Some(_) => CleanupStatus::SkippedChanged,
            None => CleanupStatus::Failed("file identity is unavailable".to_owned()),
        }
    }
}

impl Drop for CleanupGuard {
    fn drop(&mut self) {
        let _ = self.cleanup();
    }
}

fn cleanup_with_fd(
    guard: &mut CleanupGuard,
    fd: Option<RawFd>,
    error: SafeError,
    file_flush: bool,
) -> StageError {
    let mut status = guard.cleanup();
    if let Some(fd) = fd {
        status = status.merge(close_fd_checked(fd));
    }
    StageError {
        error: attach_cleanup(status, error),
        file_flush,
    }
}

fn fail_with_fd(guard: &mut CleanupGuard, fd: Option<RawFd>, error: SafeError) -> SafeError {
    cleanup_with_fd(guard, fd, error, false).error
}

fn open_root(root: &str) -> SafeResult<DirFd> {
    validate_unix_abs_dir(root, DirRole::WorkspaceRoot)?;
    let path = cstring(root, "workspace.root_invalid")?;
    let flags = libc::O_RDONLY | libc::O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
    let fd = unsafe { libc::open(path.as_ptr(), flags) };
    if fd < 0 {
        let errno = last_errno();
        let code = match errno {
            libc::ELOOP => "path.symlink",
            libc::ENOENT => "workspace.root_missing",
            libc::ENOTDIR => "workspace.root_invalid",
            libc::EACCES | libc::EPERM => "workspace.root_invalid",
            _ => "workspace.root_invalid",
        };
        return Err(SafeError::new(code, "Workspace root is not a real directory"));
    }
    Ok(DirFd(fd))
}

fn openat_component(parent: RawFd, name: &str, directory: bool) -> SafeResult<RawFd> {
    let cname = cstring(name, "path.invalid")?;
    let mut flags = libc::O_RDONLY | O_NOFOLLOW | O_CLOEXEC;
    if directory {
        flags |= libc::O_DIRECTORY;
    }
    let fd = unsafe { libc::openat(parent, cname.as_ptr(), flags) };
    if fd < 0 {
        let errno = last_errno();
        let mut code = match errno {
            libc::ELOOP => "path.symlink",
            libc::ENOENT => "file.not_found",
            libc::ENOTDIR => "file.not_directory",
            libc::EISDIR => "file.not_file",
            libc::EACCES | libc::EPERM => "file.unreadable",
            _ => "file.open_failed",
        };
        if directory && (errno == libc::ENOTDIR || errno == libc::ELOOP) {
            let mut link_st: libc::stat = unsafe { std::mem::zeroed() };
            if unsafe {
                libc::fstatat(
                    parent,
                    cname.as_ptr(),
                    &mut link_st,
                    libc::AT_SYMLINK_NOFOLLOW,
                )
            } == 0
                && (link_st.st_mode & libc::S_IFMT) == libc::S_IFLNK
            {
                code = "path.symlink";
            }
        }
        return Err(SafeError::new(code, "The path could not be opened safely"));
    }
    if !directory {
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(fd, &mut st) } != 0 {
            unsafe { libc::close(fd) };
            return Err(SafeError::new("file.unreadable", "The file could not be inspected"));
        }
        if (st.st_mode & libc::S_IFMT) != libc::S_IFREG {
            unsafe { libc::close(fd) };
            return Err(SafeError::new("file.not_file", "The path is not a regular file"));
        }
    }
    Ok(fd)
}

fn open_dir_beneath(root: &DirFd, parents: &[String]) -> SafeResult<DirFd> {
    let mut current = unsafe { libc::dup(root.0) };
    if current < 0 {
        return Err(SafeError::new("file.open_failed", "The workspace root could not be duplicated"));
    }
    for segment in parents {
        match openat_component(current, segment, true) {
            Ok(next) => {
                unsafe { libc::close(current) };
                current = next;
            }
            Err(error) => {
                unsafe { libc::close(current) };
                return Err(error);
            }
        }
    }
    Ok(DirFd(current))
}

fn split_path(relative: &str) -> SafeResult<(Vec<String>, String)> {
    let segments = validate_relative_path(relative)?;
    let name = segments.last().cloned().unwrap_or_default();
    let parents = segments[..segments.len() - 1].to_vec();
    Ok((parents, name))
}

fn stat_info(fd: RawFd) -> SafeResult<(String, u64, i64, u32)> {
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut st) } != 0 {
        return Err(SafeError::new("file.unreadable", "The file could not be inspected"));
    }
    if (st.st_mode & libc::S_IFMT) != libc::S_IFREG {
        return Err(SafeError::new("file.not_file", "The path is not a regular file"));
    }
    let id = format!("posix:{}:{}", st.st_dev, st.st_ino);
    let size = st.st_size.max(0) as u64;
    let mtime = (st.st_mtime as i64)
        .saturating_mul(1_000_000_000)
        .saturating_add(st.st_mtime_nsec as i64);
    let mode = (st.st_mode & 0o777) as u32;
    Ok((id, size, mtime, mode))
}

fn read_fd_bytes(fd: RawFd, limit: usize) -> SafeResult<Vec<u8>> {
    if unsafe { libc::lseek(fd, 0, libc::SEEK_SET) } < 0 {
        return Err(SafeError::new("file.unreadable", "The file could not be read"));
    }
    let mut data = Vec::new();
    let mut buffer = [0u8; 16 * 1024];
    loop {
        let remaining = limit.saturating_add(1).saturating_sub(data.len());
        if remaining == 0 {
            return Err(SafeError::new("file.too_large", "The file is too large"));
        }
        let want = remaining.min(buffer.len());
        let read = unsafe { libc::read(fd, buffer.as_mut_ptr() as *mut libc::c_void, want) };
        if read < 0 {
            if last_errno() == libc::EINTR {
                continue;
            }
            return Err(SafeError::new("file.unreadable", "The file could not be read"));
        }
        if read == 0 {
            break;
        }
        data.extend_from_slice(&buffer[..read as usize]);
        if data.len() > limit {
            return Err(SafeError::new("file.too_large", "The file is too large"));
        }
    }
    Ok(data)
}

fn read_file_fd(fd: RawFd, limit: usize, with_content: bool) -> SafeResult<RawInfo> {
    let (id, size, mtime, mode) = stat_info(fd)?;
    if size > limit as u64 {
        return Err(SafeError::new("file.too_large", "The file is larger than the limit"));
    }
    let bytes = read_fd_bytes(fd, limit)?;
    let hash = sha256_hex(&bytes);
    let (id2, size2, mtime2, _) = stat_info(fd)?;
    if id2 != id || size2 != size || mtime2 != mtime || size2 != bytes.len() as u64 {
        return Err(SafeError::new("file.unstable", "The file changed while it was being read"));
    }
    let content = if with_content {
        match String::from_utf8(bytes) {
            Ok(text) => Some(text),
            Err(_) => return Err(SafeError::new("file.binary", "The file is not valid UTF-8 text")),
        }
    } else {
        None
    };
    Ok(RawInfo {
        info: FileInfo {
            hash,
            size: size as i64,
            id,
            mode,
            content,
        },
    })
}

fn write_all_fd(fd: RawFd, data: &[u8]) -> SafeResult<()> {
    let mut offset = 0usize;
    while offset < data.len() {
        let written = unsafe {
            libc::write(
                fd,
                data[offset..].as_ptr() as *const libc::c_void,
                data.len() - offset,
            )
        };
        if written < 0 {
            if last_errno() == libc::EINTR {
                continue;
            }
            return Err(SafeError::new("file.write_failed", "The file could not be written"));
        }
        if written == 0 {
            return Err(SafeError::new("file.write_failed", "The file write was short"));
        }
        offset += written as usize;
    }
    Ok(())
}

fn temp_name() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{}{}-{}-{}", TEMP_PREFIX, std::process::id(), nanos, counter)
}

fn open_existing_file(parent: RawFd, name: &str) -> SafeResult<RawFd> {
    let cname = cstring(name, "path.invalid")?;
    // O_NONBLOCK makes openat return immediately on a FIFO instead of blocking for a writer.
    let flags = libc::O_RDONLY | O_NOFOLLOW | O_CLOEXEC | libc::O_NONBLOCK;
    let fd = unsafe { libc::openat(parent, cname.as_ptr(), flags) };
    if fd < 0 {
        let errno = last_errno();
        let code = match errno {
            libc::ELOOP => "path.symlink",
            libc::ENOENT | libc::ENOTDIR => "file.not_found",
            libc::EISDIR | libc::ENXIO => "file.not_file",
            libc::EACCES | libc::EPERM => "file.unreadable",
            _ => "file.open_failed",
        };
        return Err(SafeError::new(code, "The file could not be opened safely"));
    }
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut st) } != 0 || (st.st_mode & libc::S_IFMT) != libc::S_IFREG {
        unsafe { libc::close(fd) };
        return Err(SafeError::new("file.not_file", "The path is not a regular file"));
    }
    Ok(fd)
}

fn create_temp_file(parent: RawFd, mode: u32) -> SafeResult<(RawFd, String)> {
    for _ in 0..8 {
        let name = temp_name();
        let cname = cstring(&name, "path.invalid")?;
        let flags = libc::O_RDWR | libc::O_CREAT | libc::O_EXCL | O_NOFOLLOW | O_CLOEXEC;
        let fd = unsafe { libc::openat(parent, cname.as_ptr(), flags, (mode & 0o777) as libc::c_uint) };
        if fd >= 0 {
            if unsafe { libc::fchmod(fd, (mode & 0o777) as libc::mode_t) } != 0 {
                let mut status = close_fd_checked(fd);
                status = status.merge(remove_beneath(parent, &name));
                return Err(attach_cleanup(
                    status,
                    SafeError::new("file.write_failed", "The file mode could not be set"),
                ));
            }
            return Ok((fd, name));
        }
        if last_errno() != libc::EEXIST {
            return Err(SafeError::new("file.write_failed", "A temporary file could not be created"));
        }
    }
    Err(SafeError::new("file.write_failed", "A temporary file could not be created"))
}

fn same_state(
    left: &(String, u64, i64),
    right: &(String, u64, i64),
) -> bool {
    left.0 == right.0 && left.1 == right.1 && left.2 == right.2
}

pub fn probe(root: &str, recovery_dir: &str) -> SafeResult<Capability> {
    validate_unix_abs_dir(root, DirRole::WorkspaceRoot)?;
    validate_unix_abs_dir(recovery_dir, DirRole::RecoveryDir)?;
    let root_fd = open_root(root)?;
    flush_directory(root_fd.0)?;
    let recovery_fd = open_recovery_dir(recovery_dir)?;
    flush_directory(recovery_fd.0)?;
    Ok(Capability {
        platform: std::env::consts::OS.to_owned(),
        flush: true,
    })
}

pub fn read_file(root: &str, relative: &str, limit: usize) -> SafeResult<FileInfo> {
    let root_fd = open_root(root)?;
    let (parents, name) = split_path(relative)?;
    let parent = open_dir_beneath(&root_fd, &parents)?;
    let fd = open_existing_file(parent.0, &name)?;
    let result = read_file_fd(fd, limit, true);
    unsafe { libc::close(fd) };
    result.map(|raw| raw.info)
}

pub fn inspect_file(root: &str, relative: &str) -> SafeResult<FileInfo> {
    let root_fd = open_root(root)?;
    let (parents, name) = split_path(relative)?;
    let parent = open_dir_beneath(&root_fd, &parents)?;
    let fd = open_existing_file(parent.0, &name)?;
    let result = read_file_fd(fd, 256 * 1024, false);
    unsafe { libc::close(fd) };
    result.map(|raw| raw.info)
}

pub fn create_file(root: &str, relative: &str, content: &[u8], mode: u32) -> SafeResult<FileInfo> {
    let root_fd = open_root(root)?;
    let (parents, name) = split_path(relative)?;
    let parent = open_dir_beneath(&root_fd, &parents)?;
    let cname = cstring(&name, "path.invalid")?;
    let flags = libc::O_RDWR | libc::O_CREAT | libc::O_EXCL | O_NOFOLLOW | O_CLOEXEC;
    let fd = unsafe { libc::openat(parent.0, cname.as_ptr(), flags, (mode & 0o777) as libc::c_uint) };
    if fd < 0 {
        let errno = last_errno();
        let code = match errno {
            libc::EEXIST => "file.exists",
            libc::ELOOP => "path.symlink",
            libc::ENOENT => "file.not_found",
            _ => "file.write_failed",
        };
        return Err(SafeError::new(code, "The file could not be created"));
    }
    let mut guard = CleanupGuard::new(parent.0, &name);
    if !guard.adopt(fd) {
        return Err(fail_with_fd(
            &mut guard,
            Some(fd),
            SafeError::new("file.unreadable", "The created file identity could not be read"),
        ));
    }
    if hooks::enabled("PENGUIN_FS_SAFE_TEST_FAIL_CREATE_AFTER_OPEN") {
        return Err(fail_with_fd(
            &mut guard,
            Some(fd),
            SafeError::new(
                "file.write_failed",
                "Injected failure after file creation",
            ),
        ));
    }
    let outcome = (|| -> SafeResult<FileInfo> {
        if unsafe { libc::fchmod(fd, (mode & 0o777) as libc::mode_t) } != 0 {
            return Err(SafeError::new("file.write_failed", "The file mode could not be set"));
        }
        write_all_fd(fd, content)?;
        fsync_file(fd)?;
        let raw = read_file_fd(fd, 256 * 1024, false)?;
        Ok(raw.info)
    })();
    let info = match outcome {
        Ok(info) => info,
        Err(error) => return Err(fail_with_fd(&mut guard, Some(fd), error)),
    };
    let close_status = close_fd_checked(fd);
    if !close_status.is_ok() {
        let status = close_status.merge(guard.cleanup());
        return Err(attach_cleanup(
            status,
            SafeError::new("file.write_failed", "The created file could not be closed"),
        ));
    }
    if let Err(error) = flush_directory(parent.0) {
        return Err(fail_with_fd(&mut guard, None, error));
    }
    guard.disarm();
    let verify = open_existing_file(parent.0, &name)?;
    let checked = read_file_fd(verify, 256 * 1024, false);
    unsafe { libc::close(verify) };
    let checked = checked?.info;
    if checked.id != info.id || checked.hash != info.hash || checked.size != info.size {
        return Err(SafeError::new("file.verify_failed", "The created file did not verify"));
    }
    Ok(checked)
}

pub fn edit_file(
    root: &str,
    relative: &str,
    content: &[u8],
    expected_hash: &str,
) -> SafeResult<FileInfo> {
    let root_fd = open_root(root)?;
    let (parents, name) = split_path(relative)?;
    let parent = open_dir_beneath(&root_fd, &parents)?;
    let first_fd = open_existing_file(parent.0, &name)?;
    let first_raw = match read_file_fd(first_fd, 256 * 1024, false) {
        Ok(raw) => raw,
        Err(error) => {
            unsafe { libc::close(first_fd) };
            return Err(error);
        }
    };
    let first_state = (first_raw.info.id.clone(), first_raw.info.size as u64, 0);
    let first_mtime = {
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(first_fd, &mut st) } != 0 {
            unsafe { libc::close(first_fd) };
            return Err(SafeError::new("file.unreadable", "The file could not be inspected"));
        }
        (st.st_mtime as i64)
            .saturating_mul(1_000_000_000)
            .saturating_add(st.st_mtime_nsec as i64)
    };
    unsafe { libc::close(first_fd) };
    if first_raw.info.hash != expected_hash {
        return Err(SafeError::new(
            "file.changed_conflict",
            "The file changed after it was planned",
        ));
    }
    let mode = first_raw.info.mode;
    let (temp_fd, temp_name_str) = create_temp_file(parent.0, mode)?;
    let mut temp_guard = CleanupGuard::new(parent.0, &temp_name_str);
    if !temp_guard.adopt(temp_fd) {
        return Err(fail_with_fd(
            &mut temp_guard,
            Some(temp_fd),
            SafeError::new("file.unreadable", "The temporary file identity could not be read"),
        ));
    }
    let temp_info = (|| -> SafeResult<FileInfo> {
        write_all_fd(temp_fd, content)?;
        fsync_file(temp_fd)?;
        let raw = read_file_fd(temp_fd, 256 * 1024, false)?;
        Ok(raw.info)
    })();
    let temp_info = match temp_info {
        Ok(info) => info,
        Err(error) => return Err(fail_with_fd(&mut temp_guard, Some(temp_fd), error)),
    };
    let temp_close = close_fd_checked(temp_fd);
    if !temp_close.is_ok() {
        let status = temp_close.merge(temp_guard.cleanup());
        return Err(attach_cleanup(
            status,
            SafeError::new("file.write_failed", "The temporary file could not be closed"),
        ));
    }
    // Re-check the target immediately before commit.
    let check_fd = match open_existing_file(parent.0, &name) {
        Ok(fd) => fd,
        Err(error) => return Err(fail_with_fd(&mut temp_guard, None, error)),
    };
    let check = read_file_fd(check_fd, 256 * 1024, false);
    let mut check_mtime = 0i64;
    if let Ok(raw) = &check {
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(check_fd, &mut st) } != 0 {
            unsafe { libc::close(check_fd) };
            return Err(fail_with_fd(
                &mut temp_guard,
                None,
                SafeError::new("file.unreadable", "The file could not be re-checked"),
            ));
        }
        check_mtime = (st.st_mtime as i64)
            .saturating_mul(1_000_000_000)
            .saturating_add(st.st_mtime_nsec as i64);
        let _ = raw;
    }
    unsafe { libc::close(check_fd) };
    let check = match check {
        Ok(raw) => raw,
        Err(error) => return Err(fail_with_fd(&mut temp_guard, None, error)),
    };
    let check_state = (check.info.id.clone(), check.info.size as u64, check_mtime);
    let first_with_mtime = (first_state.0, first_state.1, first_mtime);
    let check_expected = (first_with_mtime.0.clone(), first_with_mtime.1, first_mtime);
    if !same_state(&check_state, &check_expected)
        || check.info.hash != first_raw.info.hash
    {
        return Err(fail_with_fd(
            &mut temp_guard,
            None,
            SafeError::new(
                "file.changed_conflict",
                "The file changed before the edit was committed",
            ),
        ));
    }
    let ctemp = cstring(&temp_name_str, "path.invalid")?;
    let cname = cstring(&name, "path.invalid")?;
    if unsafe { libc::renameat(parent.0, ctemp.as_ptr(), parent.0, cname.as_ptr()) } != 0 {
        return Err(fail_with_fd(
            &mut temp_guard,
            None,
            SafeError::new("file.write_failed", "The edited file could not be committed"),
        ));
    }
    temp_guard.disarm();
    if let Err(error) = flush_directory(parent.0) {
        return Err(error);
    }
    let verify = open_existing_file(parent.0, &name)?;
    let checked = read_file_fd(verify, 256 * 1024, false);
    unsafe { libc::close(verify) };
    let checked = checked?.info;
    if checked.id != temp_info.id || checked.hash != temp_info.hash || checked.size != temp_info.size {
        return Err(SafeError::new("file.verify_failed", "The edited file did not verify"));
    }
    Ok(checked)
}

pub fn delete_file(root: &str, relative: &str, expected_hash: &str) -> SafeResult<bool> {
    let root_fd = open_root(root)?;
    let (parents, name) = split_path(relative)?;
    let parent = open_dir_beneath(&root_fd, &parents)?;
    let first_fd = open_existing_file(parent.0, &name)?;
    let first = read_file_fd(first_fd, 256 * 1024, false);
    unsafe { libc::close(first_fd) };
    let first = first?.info;
    if first.hash != expected_hash {
        return Err(SafeError::new(
            "file.changed_conflict",
            "The file changed after it was planned",
        ));
    }
    let check_fd = open_existing_file(parent.0, &name)?;
    let check = read_file_fd(check_fd, 256 * 1024, false);
    unsafe { libc::close(check_fd) };
    let check = check?.info;
    if check.id != first.id || check.hash != first.hash || check.size != first.size {
        return Err(SafeError::new(
            "file.changed_conflict",
            "The file changed before it was deleted",
        ));
    }
    let cname = cstring(&name, "path.invalid")?;
    if unsafe { libc::unlinkat(parent.0, cname.as_ptr(), 0) } != 0 {
        let errno = last_errno();
        let code = if errno == libc::ENOENT { "file.changed_conflict" } else { "file.write_failed" };
        return Err(SafeError::new(code, "The file could not be deleted"));
    }
    flush_directory(parent.0)?;
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    let probe = unsafe { libc::fstatat(parent.0, cname.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) };
    if probe == 0 {
        return Err(SafeError::new("file.verify_failed", "The deleted file is still visible"));
    }
    if last_errno() != libc::ENOENT {
        return Err(SafeError::new("file.verify_failed", "The deletion could not be verified"));
    }
    Ok(true)
}

fn ensure_recovery_dir(path: &str) -> SafeResult<DirFd> {
    validate_unix_abs_dir(path, DirRole::RecoveryDir)?;
    let cpath = cstring(path, "recovery.invalid_dir")?;
    let flags = libc::O_RDONLY | libc::O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
    let fd = unsafe { libc::open(cpath.as_ptr(), flags) };
    if fd >= 0 {
        if unsafe { libc::fchmod(fd, 0o700) } != 0 {
            unsafe { libc::close(fd) };
            return Err(SafeError::new(
                "recovery.permissions",
                "Recovery directory permissions could not be set",
            ));
        }
        return Ok(DirFd(fd));
    }
    let open_errno = last_errno();
    if open_errno != libc::ENOENT {
        let code = if open_errno == libc::ELOOP {
            "path.symlink"
        } else {
            "recovery.invalid_dir"
        };
        return Err(SafeError::new(code, "Recovery directory is not a real directory"));
    }
    // The directory is missing. Open the direct parent first and never create parents.
    let parent_string = Path::new(path)
        .parent()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_owned();
    if parent_string.is_empty() {
        return Err(SafeError::new(
            "recovery.dir_failed",
            "Recovery directory has no valid parent directory",
        ));
    }
    let cparent = cstring(&parent_string, "recovery.dir_failed")?;
    let parent_fd = unsafe { libc::open(cparent.as_ptr(), flags) };
    if parent_fd < 0 {
        let errno = last_errno();
        if errno == libc::ELOOP {
            return Err(SafeError::new("path.symlink", "Recovery parent is a symlink"));
        }
        return Err(SafeError::new(
            "recovery.dir_failed",
            format!(
                "Parent of the recovery directory is missing or invalid (errno {})",
                errno
            ),
        ));
    }
    let mut created = false;
    if unsafe { libc::mkdir(cpath.as_ptr(), 0o700) } == 0 {
        created = true;
    } else {
        let errno = last_errno();
        if errno != libc::EEXIST {
            let close_status = close_fd_checked(parent_fd);
            return Err(attach_cleanup(
                close_status,
                SafeError::new(
                    "recovery.dir_failed",
                    format!("Recovery directory could not be created (errno {})", errno),
                ),
            ));
        }
    }
    let fd = unsafe { libc::open(cpath.as_ptr(), flags) };
    if fd < 0 {
        let errno = last_errno();
        let code = if errno == libc::ELOOP {
            "path.symlink"
        } else {
            "recovery.invalid_dir"
        };
        let mut status = CleanupStatus::Ok;
        if created {
            if unsafe { libc::rmdir(cpath.as_ptr()) } != 0 && last_errno() != libc::ENOENT {
                status = CleanupStatus::Failed(format!("rmdir: errno {}", last_errno()));
            }
        }
        status = status.merge(close_fd_checked(parent_fd));
        return Err(attach_cleanup(
            status,
            SafeError::new(code, "Recovery directory is not a real directory"),
        ));
    }
    if created {
        if let Err(error) = flush_created_dir(
            parent_fd,
            hooks::enabled("PENGUIN_FS_SAFE_TEST_FAIL_PARENT_FLUSH"),
        ) {
            unsafe { libc::close(fd) };
            let rmdir_ok = unsafe { libc::rmdir(cpath.as_ptr()) } == 0;
            let rmdir_errno = if rmdir_ok { 0 } else { last_errno() };
            let close_status = close_fd_checked(parent_fd);
            let mut status = close_status;
            if !rmdir_ok && rmdir_errno != libc::ENOENT {
                status = CleanupStatus::Failed(format!("rmdir: errno {}", rmdir_errno)).merge(status);
            }
            return Err(attach_cleanup(status, error));
        }
        if let Err(error) = flush_created_dir(fd, false) {
            unsafe { libc::close(fd) };
            let rmdir_ok = unsafe { libc::rmdir(cpath.as_ptr()) } == 0;
            let rmdir_errno = if rmdir_ok { 0 } else { last_errno() };
            let close_status = close_fd_checked(parent_fd);
            let mut status = close_status;
            if !rmdir_ok && rmdir_errno != libc::ENOENT {
                status = CleanupStatus::Failed(format!("rmdir: errno {}", rmdir_errno)).merge(status);
            }
            return Err(attach_cleanup(status, error));
        }
    }
    let parent_close = close_fd_checked(parent_fd);
    if !parent_close.is_ok() {
        if created {
            unsafe { libc::rmdir(cpath.as_ptr()) };
        }
        unsafe { libc::close(fd) };
        return Err(attach_cleanup(
            parent_close,
            SafeError::new(
                "recovery.dir_failed",
                "Parent directory handle could not be closed",
            ),
        ));
    }
    if unsafe { libc::fchmod(fd, 0o700) } != 0 {
        unsafe { libc::close(fd) };
        return Err(SafeError::new(
            "recovery.permissions",
            "Recovery directory permissions could not be set",
        ));
    }
    Ok(DirFd(fd))
}

fn open_recovery_dir(path: &str) -> SafeResult<DirFd> {
    ensure_recovery_dir(path)
}

fn scan_usage_fd(dir: RawFd) -> SafeResult<(u64, u32)> {
    let dup = unsafe { libc::dup(dir) };
    if dup < 0 {
        return Err(SafeError::new("recovery.scan_failed", "Recovery usage could not be read"));
    }
    let stream = unsafe { libc::fdopendir(dup) };
    if stream.is_null() {
        unsafe { libc::close(dup) };
        return Err(SafeError::new("recovery.scan_failed", "Recovery usage could not be read"));
    }
    let mut bytes = 0u64;
    let mut files = 0u32;
    loop {
        let entry = unsafe { libc::readdir(stream) };
        if entry.is_null() {
            break;
        }
        let raw_name = unsafe { CStr::from_ptr((*entry).d_name.as_ptr()) };
        let name = match raw_name.to_str() {
            Ok(value) => value,
            Err(_) => {
                unsafe { libc::closedir(stream) };
                return Err(SafeError::new("recovery.scan_failed", "Recovery entry name is invalid"));
            }
        };
        if name == "." || name == ".." {
            continue;
        }
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        let probe = unsafe {
            libc::fstatat(
                dir,
                (*entry).d_name.as_ptr(),
                &mut st,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        if probe != 0 || (st.st_mode & libc::S_IFMT) != libc::S_IFREG {
            unsafe { libc::closedir(stream) };
            return Err(SafeError::new(
                "recovery.scan_failed",
                "The recovery directory contains a non-regular entry",
            ));
        }
        bytes = bytes.saturating_add(st.st_size.max(0) as u64);
        files = files.saturating_add(1);
    }
    unsafe { libc::closedir(stream) };
    Ok((bytes, files))
}

pub fn recovery_usage(recovery_dir: &str) -> SafeResult<RecoveryUsage> {
    let _gate = acquire_recovery_gate_locked(recovery_dir)?;
    let dir = open_recovery_dir(recovery_dir)?;
    let (bytes, files) = scan_usage_fd(dir.0)?;
    Ok(RecoveryUsage {
        bytes: bytes.min(i64::MAX as u64) as i64,
        files,
    })
}

pub fn acquire_recovery_gate(recovery_dir: &str) -> SafeResult<RecoveryGateInner> {
    acquire_recovery_gate_locked(recovery_dir)
}

fn acquire_recovery_gate_locked(recovery_dir: &str) -> SafeResult<RecoveryGateInner> {
    let dir = open_recovery_dir(recovery_dir)?;
    let name = cstring(".recovery.lock", "recovery.invalid_name")?;
    let flags = libc::O_RDWR | libc::O_CREAT | O_NOFOLLOW | O_CLOEXEC;
    let fd = unsafe { libc::openat(dir.0, name.as_ptr(), flags, 0o600 as libc::c_uint) };
    if fd < 0 {
        let code = if last_errno() == libc::ELOOP { "path.symlink" } else { "lock.failed" };
        return Err(SafeError::new(code, "The recovery lock could not be opened"));
    }
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut st) } != 0 || (st.st_mode & libc::S_IFMT) != libc::S_IFREG {
        unsafe { libc::close(fd) };
        return Err(SafeError::new("lock.failed", "The recovery lock is not a regular file"));
    }
    if unsafe { libc::fchmod(fd, 0o600) } != 0 {
        unsafe { libc::close(fd) };
        return Err(SafeError::new(
            "recovery.permissions",
            "The recovery lock mode could not be set",
        ));
    }
    let key = GateKey {
        dev: st.st_dev as u64,
        ino: st.st_ino as u64,
    };
    let current = std::thread::current().id();
    let mut state = lock_gate_state();
    if let Some(entry) = state.entries.get_mut(&key) {
        if entry.owner_thread == current {
            entry.depth = entry.depth.saturating_add(1);
            discard_gate_open(fd, dir);
            return Ok(RecoveryGateInner { key });
        }
        discard_gate_open(fd, dir);
        return Err(SafeError::new(
            "lock.busy",
            "Another recovery operation in this process holds the lock",
        ));
    }
    if state.poisoned.contains(&key) {
        discard_gate_open(fd, dir);
        return Err(SafeError::new(
            "lock.failed",
            "The recovery lock is unavailable after a failed release",
        ));
    }
    if unsafe { libc::flock(fd, libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        let errno = last_errno();
        discard_gate_open(fd, dir);
        if errno == libc::EWOULDBLOCK || errno == libc::EAGAIN {
            return Err(SafeError::new("lock.busy", "Another recovery process holds the lock"));
        }
        return Err(SafeError::new("lock.failed", "The recovery lock could not be acquired"));
    }
    state.entries.insert(
        key,
        GateEntry {
            owner_thread: current,
            depth: 1,
            lock: GateLock {
                dir: Some(dir),
                lock_fd: fd,
            },
        },
    );
    Ok(RecoveryGateInner { key })
}

pub fn claim_recovering(recovery_dir: &str, change_id: &str) -> SafeResult<()> {
    validate_change_id(change_id)?;
    let _gate = acquire_recovery_gate_locked(recovery_dir)?;
    let dir = open_recovery_dir(recovery_dir)?;
    let source = format!("{}.intent", change_id);
    let target = format!("{}.recovering", change_id);
    let csource = cstring(&source, "recovery.invalid_name")?;
    let ctarget = cstring(&target, "recovery.invalid_name")?;
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstatat(dir.0, csource.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) } != 0 {
        return Err(SafeError::new("recovery.intent_missing", "The recovery intent does not exist"));
    }
    if (st.st_mode & libc::S_IFMT) != libc::S_IFREG {
        return Err(SafeError::new("recovery.intent_invalid", "The recovery intent is not a regular file"));
    }
    let mut dst_st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstatat(dir.0, ctarget.as_ptr(), &mut dst_st, libc::AT_SYMLINK_NOFOLLOW) } == 0
    {
        return Err(SafeError::new("recovery.already_claimed", "A recovering file already exists"));
    }
    #[cfg(target_os = "linux")]
    {
        let status = unsafe {
            libc::renameat2(
                dir.0,
                csource.as_ptr(),
                dir.0,
                ctarget.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        };
        if status == 0 {
            flush_directory(dir.0)?;
            return Ok(());
        }
        let errno = last_errno();
        if errno == libc::EEXIST {
            return Err(SafeError::new("recovery.already_claimed", "A recovering file already exists"));
        }
        if errno != libc::ENOSYS && errno != libc::EINVAL {
            return Err(SafeError::new("recovery.claim_failed", "The recovery intent could not be claimed"));
        }
    }
    // macOS and POSIX fallbacks: linkat fails if the destination exists, then remove the intent.
    if unsafe { libc::linkat(dir.0, csource.as_ptr(), dir.0, ctarget.as_ptr(), 0) } != 0 {
        let errno = last_errno();
        let code = if errno == libc::EEXIST { "recovery.already_claimed" } else { "recovery.claim_failed" };
        return Err(SafeError::new(code, "The recovery intent could not be claimed"));
    }
    if unsafe { libc::unlinkat(dir.0, csource.as_ptr(), 0) } != 0 {
        return Err(SafeError::new("recovery.claim_failed", "The old intent name could not be removed"));
    }
    flush_directory(dir.0)?;
    Ok(())
}

fn test_pause_after_recovery_open() {
    let marker = match hooks::value("PENGUIN_FS_SAFE_TEST_PAUSE_AFTER_RECOVERY_OPEN") {
        Some(value) => value,
        None => return,
    };
    let dir = Path::new(&marker);
    if std::fs::write(dir.join("paused"), b"paused").is_err() {
        return;
    }
    let resume = dir.join("resume");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    while !resume.exists() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}

pub fn write_recovery_stage(
    recovery_dir: &str,
    name: &str,
    data: &[u8],
    mode: u32,
) -> Result<FileInfo, StageError> {
    let map_err = |error: SafeError| StageError {
        error,
        file_flush: false,
    };
    validate_recovery_name(name).map_err(map_err)?;
    let _gate = acquire_recovery_gate_locked(recovery_dir).map_err(map_err)?;
    let dir = open_recovery_dir(recovery_dir).map_err(map_err)?;
    test_pause_after_recovery_open();
    let (used, _) = scan_usage_fd(dir.0).map_err(map_err)?;
    let new_size = data.len() as u64;
    if new_size > RECOVERY_CAP || used.saturating_add(new_size) > RECOVERY_CAP {
        return Err(map_err(SafeError::new(
            "recovery.cap_exceeded",
            "The recovery store reached its 64 MiB limit",
        )));
    }
    let cname = cstring(name, "recovery.invalid_name").map_err(map_err)?;
    let flags = libc::O_RDWR | libc::O_CREAT | libc::O_EXCL | O_NOFOLLOW | O_CLOEXEC;
    let fd = unsafe { libc::openat(dir.0, cname.as_ptr(), flags, 0o600 as libc::c_uint) };
    if fd < 0 {
        let errno = last_errno();
        let code = match errno {
            libc::EEXIST => "recovery.exists",
            libc::ELOOP => "path.symlink",
            _ => "recovery.write_failed",
        };
        return Err(map_err(SafeError::new(code, "The recovery file could not be created")));
    }
    let mut guard = CleanupGuard::new(dir.0, name);
    if !guard.adopt(fd) {
        return Err(cleanup_with_fd(
            &mut guard,
            Some(fd),
            SafeError::new("recovery.write_failed", "The recovery file identity could not be read"),
            false,
        ));
    }
    let _ = mode;
    if unsafe { libc::fchmod(fd, 0o600 as libc::mode_t) } != 0 {
        return Err(cleanup_with_fd(
            &mut guard,
            Some(fd),
            SafeError::new("recovery.permissions", "The recovery file mode could not be set"),
            false,
        ));
    }
    if hooks::matches_suffix("PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_WRITE", name) {
        return Err(cleanup_with_fd(
            &mut guard,
            Some(fd),
            SafeError::new("recovery.write_failed", "Injected recovery write failure"),
            false,
        ));
    }
    if let Err(error) = write_all_fd(fd, data) {
        return Err(cleanup_with_fd(&mut guard, Some(fd), error, false));
    }
    let file_flush = if hooks::matches_suffix("PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_FILE_FLUSH", name) {
        Err(SafeError::new(
            "flush.failed",
            "The file could not be flushed to disk (injected)",
        ))
    } else {
        fsync_file(fd)
    };
    if let Err(error) = file_flush {
        return Err(cleanup_with_fd(&mut guard, Some(fd), error, true));
    }
    let info = match read_file_fd(fd, 256 * 1024 * 1024, false) {
        Ok(raw) => raw.info,
        Err(error) => return Err(cleanup_with_fd(&mut guard, Some(fd), error, false)),
    };
    if hooks::matches_suffix("PENGUIN_FS_SAFE_TEST_REPLACE_BEFORE_VERIFY", name) {
        let _ = unsafe { libc::unlinkat(dir.0, cname.as_ptr(), 0) };
        let rfd = unsafe {
            libc::openat(
                dir.0,
                cname.as_ptr(),
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | O_NOFOLLOW | O_CLOEXEC,
                0o600 as libc::c_uint,
            )
        };
        if rfd >= 0 {
            let _ = write_all_fd(rfd, b"REPLACED-BY-OTHER-WRITER");
            unsafe { libc::close(rfd) };
        }
    }
    let dir_flush = if hooks::matches_suffix("PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_DIR_FLUSH", name) {
        Err(SafeError::new("flush.failed", "Directory flush failed (injected)"))
    } else {
        flush_directory(dir.0)
    };
    if let Err(error) = dir_flush {
        return Err(cleanup_with_fd(&mut guard, Some(fd), error, false));
    }
    if hooks::matches_suffix("PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_VERIFY", name) {
        return Err(cleanup_with_fd(
            &mut guard,
            Some(fd),
            SafeError::new(
                "recovery.verify_failed",
                "The recovery file could not be verified (injected)",
            ),
            false,
        ));
    }
    let vfd = unsafe {
        libc::openat(
            dir.0,
            cname.as_ptr(),
            libc::O_RDONLY | O_NOFOLLOW | O_CLOEXEC,
        )
    };
    if vfd < 0 {
        return Err(cleanup_with_fd(
            &mut guard,
            Some(fd),
            SafeError::new("recovery.verify_failed", "The recovery file could not be verified"),
            false,
        ));
    }
    let checked = read_file_fd(vfd, 256 * 1024 * 1024, false);
    let verify_close = close_fd_checked(vfd);
    let checked = match checked {
        Ok(raw) => raw.info,
        Err(_) => {
            return Err(cleanup_with_fd(
                &mut guard,
                Some(fd),
                SafeError::new("recovery.verify_failed", "The recovery file could not be verified"),
                false,
            ));
        }
    };
    if checked.hash != info.hash || checked.size != info.size || checked.id != info.id {
        let stage = cleanup_with_fd(
            &mut guard,
            Some(fd),
            SafeError::new("recovery.verify_failed", "The recovery file did not verify"),
            false,
        );
        let stage = StageError {
            error: attach_cleanup(verify_close, stage.error),
            file_flush: false,
        };
        return Err(stage);
    }
    guard.disarm();
    let close_status = close_fd_checked(fd).merge(verify_close);
    if !close_status.is_ok() {
        return Err(StageError {
            error: attach_cleanup(
                close_status,
                SafeError::new("recovery.write_failed", "The recovery file handle could not be closed"),
            ),
            file_flush: false,
        });
    }
    Ok(checked)
}

pub fn write_recovery_file(
    recovery_dir: &str,
    name: &str,
    data: &[u8],
    mode: u32,
) -> SafeResult<FileInfo> {
    write_recovery_stage(recovery_dir, name, data, mode).map_err(|stage| stage.error)
}
