use crate::error::{SafeError, SafeResult};
use crate::model::{Capability, FileInfo, RecoveryUsage};
use crate::path::{validate_change_id, validate_recovery_name, validate_relative_path};
use sha2::{Digest, Sha256};
use std::ffi::{CStr, CString};
use std::os::fd::RawFd;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

const O_NOFOLLOW: libc::c_int = libc::O_NOFOLLOW;
const O_CLOEXEC: libc::c_int = libc::O_CLOEXEC;
const RECOVERY_CAP: u64 = 64 * 1024 * 1024;
const TEMP_PREFIX: &str = ".penguin-fs-tmp-";
static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

pub struct RecoveryGateInner {
    dir: Option<DirFd>,
    lock_fd: RawFd,
}

impl Drop for RecoveryGateInner {
    fn drop(&mut self) {
        if self.lock_fd >= 0 {
            unsafe {
                libc::flock(self.lock_fd, libc::LOCK_UN);
                libc::close(self.lock_fd);
            }
        }
        let _ = self.dir.take();
    }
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
    std::env::var_os("PENGUIN_FS_SAFE_TEST_FAIL_DIRECTORY_FLUSH").is_some()
}

fn fsync_file(fd: RawFd) -> SafeResult<()> {
    if unsafe { libc::fsync(fd) } != 0 {
        return Err(SafeError::new("flush.failed", "The file could not be flushed to disk"));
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

fn open_root(root: &str) -> SafeResult<DirFd> {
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
    let flags = libc::O_RDONLY | O_NOFOLLOW | O_CLOEXEC;
    let fd = unsafe { libc::openat(parent, cname.as_ptr(), flags) };
    if fd < 0 {
        let errno = last_errno();
        let code = match errno {
            libc::ELOOP => "path.symlink",
            libc::ENOENT | libc::ENOTDIR => "file.not_found",
            libc::EISDIR => "file.not_file",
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
                unsafe {
                    libc::close(fd);
                    libc::unlinkat(parent, cname.as_ptr(), 0);
                }
                return Err(SafeError::new("file.write_failed", "The file mode could not be set"));
            }
            return Ok((fd, name));
        }
        if last_errno() != libc::EEXIST {
            return Err(SafeError::new("file.write_failed", "A temporary file could not be created"));
        }
    }
    Err(SafeError::new("file.write_failed", "A temporary file could not be created"))
}

fn remove_beneath(parent: RawFd, name: &str) {
    if let Ok(cname) = CString::new(name) {
        unsafe {
            libc::unlinkat(parent, cname.as_ptr(), 0);
        }
    }
}

fn same_state(left: &(String, u64, i64), right: &(String, u64, i64)) -> bool {
    left.0 == right.0 && left.1 == right.1 && left.2 == right.2
}

pub fn probe(root: &str, recovery_dir: &str) -> SafeResult<Capability> {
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
    let outcome = (|| -> SafeResult<FileInfo> {
        if unsafe { libc::fchmod(fd, (mode & 0o777) as libc::mode_t) } != 0 {
            return Err(SafeError::new("file.write_failed", "The file mode could not be set"));
        }
        write_all_fd(fd, content)?;
        fsync_file(fd)?;
        let raw = read_file_fd(fd, 256 * 1024, false)?;
        Ok(raw.info)
    })();
    unsafe { libc::close(fd) };
    let info = match outcome {
        Ok(info) => info,
        Err(error) => {
            remove_beneath(parent.0, &name);
            return Err(error);
        }
    };
    if let Err(error) = flush_directory(parent.0) {
        remove_beneath(parent.0, &name);
        return Err(error);
    }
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
    let temp_info = (|| -> SafeResult<(String, FileInfo)> {
        write_all_fd(temp_fd, content)?;
        fsync_file(temp_fd)?;
        let raw = read_file_fd(temp_fd, 256 * 1024, false)?;
        Ok((String::new(), raw.info))
    })();
    unsafe { libc::close(temp_fd) };
    let temp_info = match temp_info {
        Ok((_, info)) => info,
        Err(error) => {
            remove_beneath(parent.0, &temp_name_str);
            return Err(error);
        }
    };
    // Re-check the target immediately before commit.
    let check_fd = match open_existing_file(parent.0, &name) {
        Ok(fd) => fd,
        Err(error) => {
            remove_beneath(parent.0, &temp_name_str);
            return Err(error);
        }
    };
    let check = read_file_fd(check_fd, 256 * 1024, false);
    let mut check_mtime = 0i64;
    if let Ok(raw) = &check {
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(check_fd, &mut st) } != 0 {
            unsafe { libc::close(check_fd) };
            remove_beneath(parent.0, &temp_name_str);
            return Err(SafeError::new("file.unreadable", "The file could not be re-checked"));
        }
        check_mtime = (st.st_mtime as i64)
            .saturating_mul(1_000_000_000)
            .saturating_add(st.st_mtime_nsec as i64);
        let _ = raw;
    }
    unsafe { libc::close(check_fd) };
    let check = match check {
        Ok(raw) => raw,
        Err(error) => {
            remove_beneath(parent.0, &temp_name_str);
            return Err(error);
        }
    };
    let check_state = (check.info.id.clone(), check.info.size as u64, check_mtime);
    let first_with_mtime = (first_state.0, first_state.1, first_mtime);
    let check_expected = (first_with_mtime.0.clone(), first_with_mtime.1, first_mtime);
    if !same_state(&check_state, &check_expected) || check.info.hash != first_raw.info.hash {
        remove_beneath(parent.0, &temp_name_str);
        return Err(SafeError::new(
            "file.changed_conflict",
            "The file changed before the edit was committed",
        ));
    }
    let ctemp = cstring(&temp_name_str, "path.invalid")?;
    let cname = cstring(&name, "path.invalid")?;
    if unsafe { libc::renameat(parent.0, ctemp.as_ptr(), parent.0, cname.as_ptr()) } != 0 {
        remove_beneath(parent.0, &temp_name_str);
        return Err(SafeError::new("file.write_failed", "The edited file could not be committed"));
    }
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
        let code = if errno == libc::ENOENT {
            "file.changed_conflict"
        } else {
            "file.write_failed"
        };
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
    if path.is_empty() || path.contains('\0') {
        return Err(SafeError::new("recovery.invalid_dir", "Recovery directory is invalid"));
    }
    if !Path::new(path).is_absolute() {
        return Err(SafeError::new("recovery.invalid_dir", "Recovery directory must be absolute"));
    }
    let cpath = cstring(path, "recovery.invalid_dir")?;
    let flags = libc::O_RDONLY | libc::O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
    let mut fd = unsafe { libc::open(cpath.as_ptr(), flags) };
    if fd < 0 {
        if last_errno() == libc::ENOENT {
            if unsafe { libc::mkdir(cpath.as_ptr(), 0o700) } != 0 && last_errno() != libc::EEXIST {
                return Err(SafeError::new("recovery.dir_failed", "Recovery directory could not be created"));
            }
            fd = unsafe { libc::open(cpath.as_ptr(), flags) };
        }
        if fd < 0 {
            let code = if last_errno() == libc::ELOOP {
                "path.symlink"
            } else {
                "recovery.invalid_dir"
            };
            return Err(SafeError::new(code, "Recovery directory is not a real directory"));
        }
    }
    if unsafe { libc::fchmod(fd, 0o700) } != 0 {
        unsafe { libc::close(fd) };
        return Err(SafeError::new("recovery.permissions", "Recovery directory permissions could not be set"));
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
        if probe == 0 && (st.st_mode & libc::S_IFMT) == libc::S_IFREG {
            bytes = bytes.saturating_add(st.st_size.max(0) as u64);
            files = files.saturating_add(1);
        }
    }
    unsafe { libc::closedir(stream) };
    Ok((bytes, files))
}

pub fn recovery_usage(recovery_dir: &str) -> SafeResult<RecoveryUsage> {
    let dir = open_recovery_dir(recovery_dir)?;
    let (bytes, files) = scan_usage_fd(dir.0)?;
    Ok(RecoveryUsage {
        bytes: bytes.min(i64::MAX as u64) as i64,
        files,
    })
}

pub fn acquire_recovery_gate(recovery_dir: &str) -> SafeResult<RecoveryGateInner> {
    let dir = open_recovery_dir(recovery_dir)?;
    let name = cstring(".recovery.lock", "recovery.invalid_name")?;
    let flags = libc::O_RDWR | libc::O_CREAT | O_NOFOLLOW | O_CLOEXEC;
    let fd = unsafe { libc::openat(dir.0, name.as_ptr(), flags, 0o600 as libc::c_uint) };
    if fd < 0 {
        let code = if last_errno() == libc::ELOOP {
            "path.symlink"
        } else {
            "lock.failed"
        };
        return Err(SafeError::new(code, "The recovery lock could not be opened"));
    }
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut st) } != 0 || (st.st_mode & libc::S_IFMT) != libc::S_IFREG {
        unsafe { libc::close(fd) };
        return Err(SafeError::new("lock.failed", "The recovery lock is not a regular file"));
    }
    if unsafe { libc::fchmod(fd, 0o600) } != 0 {
        unsafe { libc::close(fd) };
        return Err(SafeError::new("recovery.permissions", "The recovery lock mode could not be set"));
    }
    if unsafe { libc::flock(fd, libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        let errno = last_errno();
        unsafe { libc::close(fd) };
        if errno == libc::EWOULDBLOCK || errno == libc::EAGAIN {
            return Err(SafeError::new("lock.busy", "Another recovery process holds the lock"));
        }
        return Err(SafeError::new("lock.failed", "The recovery lock could not be acquired"));
    }
    Ok(RecoveryGateInner {
        dir: Some(dir),
        lock_fd: fd,
    })
}

pub fn claim_recovering(recovery_dir: &str, change_id: &str) -> SafeResult<()> {
    validate_change_id(change_id)?;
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
    if unsafe { libc::fstatat(dir.0, ctarget.as_ptr(), &mut dst_st, libc::AT_SYMLINK_NOFOLLOW) } == 0 {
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
        let code = if errno == libc::EEXIST {
            "recovery.already_claimed"
        } else {
            "recovery.claim_failed"
        };
        return Err(SafeError::new(code, "The recovery intent could not be claimed"));
    }
    if unsafe { libc::unlinkat(dir.0, csource.as_ptr(), 0) } != 0 {
        return Err(SafeError::new("recovery.claim_failed", "The old intent name could not be removed"));
    }
    flush_directory(dir.0)?;
    Ok(())
}

pub fn write_recovery_file(
    recovery_dir: &str,
    name: &str,
    data: &[u8],
    mode: u32,
) -> SafeResult<FileInfo> {
    validate_recovery_name(name)?;
    let dir = open_recovery_dir(recovery_dir)?;
    let (used, _) = scan_usage_fd(dir.0)?;
    let new_size = data.len() as u64;
    if new_size > RECOVERY_CAP || used.saturating_add(new_size) > RECOVERY_CAP {
        return Err(SafeError::new(
            "recovery.cap_exceeded",
            "The recovery store reached its 64 MiB limit",
        ));
    }
    let cname = cstring(name, "recovery.invalid_name")?;
    let flags = libc::O_RDWR | libc::O_CREAT | libc::O_EXCL | O_NOFOLLOW | O_CLOEXEC;
    let fd = unsafe { libc::openat(dir.0, cname.as_ptr(), flags, 0o600 as libc::c_uint) };
    if fd < 0 {
        let errno = last_errno();
        let code = match errno {
            libc::EEXIST => "recovery.exists",
            libc::ELOOP => "path.symlink",
            _ => "recovery.write_failed",
        };
        return Err(SafeError::new(code, "The recovery file could not be created"));
    }
    let outcome = (|| -> SafeResult<FileInfo> {
        let _ = mode;
        if unsafe { libc::fchmod(fd, 0o600 as libc::mode_t) } != 0 {
            return Err(SafeError::new("recovery.permissions", "The recovery file mode could not be set"));
        }
        write_all_fd(fd, data)?;
        fsync_file(fd)?;
        let raw = read_file_fd(fd, 256 * 1024 * 1024, false)?;
        Ok(raw.info)
    })();
    unsafe { libc::close(fd) };
    let info = match outcome {
        Ok(info) => info,
        Err(error) => {
            remove_beneath(dir.0, name);
            return Err(error);
        }
    };
    if let Err(error) = flush_directory(dir.0) {
        remove_beneath(dir.0, name);
        return Err(error);
    }
    let fd = unsafe { libc::openat(dir.0, cname.as_ptr(), libc::O_RDONLY | O_NOFOLLOW | O_CLOEXEC) };
    if fd < 0 {
        return Err(SafeError::new("recovery.verify_failed", "The recovery file could not be verified"));
    }
    let checked = read_file_fd(fd, 256 * 1024 * 1024, false);
    unsafe { libc::close(fd) };
    let checked = checked?.info;
    if checked.hash != info.hash || checked.size != info.size || checked.id != info.id {
        return Err(SafeError::new("recovery.verify_failed", "The recovery file did not verify"));
    }
    Ok(checked)
}
