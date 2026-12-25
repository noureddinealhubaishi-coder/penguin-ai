use crate::error::{SafeError, SafeResult};
use crate::model::{Capability, FileInfo, RecoveryUsage};
use crate::path::{validate_change_id, validate_recovery_name, validate_relative_path};
use ntapi::ntioapi::{
    FILE_CREATE, FILE_DIRECTORY_FILE, FILE_NON_DIRECTORY_FILE, FILE_OPEN, FILE_OPEN_IF,
    FILE_OPEN_REPARSE_POINT, FILE_RENAME_INFORMATION, FILE_SYNCHRONOUS_IO_NONALERT,
    IO_STATUS_BLOCK, NtCreateFile, NtSetInformationFile,
};
use sha2::{Digest, Sha256};
use std::ffi::OsStr;
use std::mem::size_of;
use std::os::windows::ffi::OsStrExt;
use std::ptr::null_mut;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use winapi::shared::minwindef::{DWORD, FALSE, TRUE};
use winapi::shared::ntdef::{
    BOOLEAN, HANDLE, LARGE_INTEGER, NTSTATUS, OBJECT_ATTRIBUTES, OBJ_CASE_INSENSITIVE, ULONG,
    UNICODE_STRING,
};
use winapi::shared::ntstatus::{
    STATUS_ACCESS_DENIED, STATUS_DELETE_PENDING, STATUS_FILE_IS_A_DIRECTORY,
    STATUS_IO_REPARSE_TAG_NOT_HANDLED, STATUS_NOT_A_DIRECTORY, STATUS_OBJECT_NAME_COLLISION,
    STATUS_OBJECT_NAME_NOT_FOUND, STATUS_OBJECT_PATH_INVALID, STATUS_OBJECT_PATH_NOT_FOUND,
    STATUS_OBJECT_PATH_SYNTAX_BAD, STATUS_REPARSE_POINT_ENCOUNTERED, STATUS_SHARING_VIOLATION,
};
use winapi::um::errhandlingapi::GetLastError;
use winapi::um::fileapi::{
    CreateDirectoryW, CreateFileW, FlushFileBuffers, GetFileType, LockFileEx, ReadFile,
    SetFileInformationByHandle, SetFilePointerEx, UnlockFileEx, WriteFile, FILE_BASIC_INFO,
    FILE_DISPOSITION_INFO, FILE_ID_INFO, FILE_STANDARD_INFO, OPEN_EXISTING,
};
use winapi::um::handleapi::{CloseHandle, DuplicateHandle, INVALID_HANDLE_VALUE};
use winapi::um::minwinbase::{
    FileAttributeTagInfo, FileBasicInfo, FileDispositionInfo, FileIdInfo, FileStandardInfo,
    LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY, OVERLAPPED,
};
use winapi::um::winbase::{
    GetFileInformationByHandleEx, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    FILE_TYPE_DISK,
};
use winapi::um::processthreadsapi::GetCurrentProcess;
use winapi::um::winnt::{
    DELETE, DUPLICATE_SAME_ACCESS, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_REPARSE_POINT,
    FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ,
    FILE_SHARE_WRITE, FILE_TRAVERSE, GENERIC_READ, GENERIC_WRITE, SYNCHRONIZE,
};

const RECOVERY_CAP: u64 = 64 * 1024 * 1024;
const TEMP_PREFIX: &str = ".penguin-fs-tmp-";
static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

pub struct RecoveryGateInner {
    dir: Option<OwnedHandle>,
    lock: Option<OwnedHandle>,
}

impl Drop for RecoveryGateInner {
    fn drop(&mut self) {
        if let Some(lock) = self.lock.take() {
            let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
            unsafe {
                UnlockFileEx(lock.0, 0, u32::MAX, u32::MAX, &mut overlapped);
            }
        }
        let _ = self.lock.take();
        let _ = self.dir.take();
    }
}

struct OwnedHandle(HANDLE);

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if self.0 != INVALID_HANDLE_VALUE && !self.0.is_null() {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

#[repr(C)]
struct AttributeTagInfo {
    file_attributes: DWORD,
    reparse_tag: DWORD,
}

struct Meta {
    id: String,
    size: u64,
    mtime: i64,
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn wide_null(value: &str) -> Vec<u16> {
    OsStr::new(value).encode_wide().chain(std::iter::once(0)).collect()
}

fn wide_units(value: &str) -> Vec<u16> {
    OsStr::new(value).encode_wide().collect()
}

fn injected_flush_failure() -> bool {
    std::env::var_os("PENGUIN_FS_SAFE_TEST_FAIL_DIRECTORY_FLUSH").is_some()
}

fn map_status(status: NTSTATUS, context: &'static str) -> SafeError {
    let code = match status {
        STATUS_OBJECT_NAME_NOT_FOUND | STATUS_OBJECT_PATH_NOT_FOUND => "file.not_found",
        STATUS_OBJECT_NAME_COLLISION => "file.exists",
        STATUS_REPARSE_POINT_ENCOUNTERED | STATUS_IO_REPARSE_TAG_NOT_HANDLED => "path.junction",
        STATUS_SHARING_VIOLATION => "file.changed_conflict",
        STATUS_ACCESS_DENIED => "file.unreadable",
        STATUS_NOT_A_DIRECTORY => "file.not_directory",
        STATUS_FILE_IS_A_DIRECTORY => "file.not_file",
        STATUS_DELETE_PENDING => "file.changed_conflict",
        STATUS_OBJECT_PATH_INVALID | STATUS_OBJECT_PATH_SYNTAX_BAD => "path.invalid",
        _ => context,
    };
    SafeError::new(code, "The file operation was refused")
}

fn win32_error(default_code: &'static str, message: &'static str) -> SafeError {
    let code = unsafe { GetLastError() };
    let mapped = match code {
        2 | 3 => "file.not_found",
        5 => "file.unreadable",
        19 => "file.write_failed",
        32 => "file.changed_conflict",
        33 => "lock.busy",
        80 | 183 => "file.exists",
        112 => "file.write_failed",
        1 | 50 => "flush.unsupported",
        1008 | 1009 | 1010 | 1011 | 1012 => "lock.failed",
        _ => default_code,
    };
    SafeError::new(mapped, message)
}

fn check_not_reparse(handle: HANDLE) -> SafeResult<()> {
    let mut tag = AttributeTagInfo {
        file_attributes: 0,
        reparse_tag: 0,
    };
    let ok = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileAttributeTagInfo,
            &mut tag as *mut _ as *mut winapi::ctypes::c_void,
            size_of::<AttributeTagInfo>() as DWORD,
        )
    };
    if ok == 0 {
        return Err(win32_error("file.unreadable", "The file attributes could not be read"));
    }
    if (tag.file_attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
        return Err(SafeError::new(
            "path.junction",
            "Symbolic links and junctions are not allowed",
        ));
    }
    Ok(())
}

fn standard_info(handle: HANDLE) -> SafeResult<FILE_STANDARD_INFO> {
    let mut info: FILE_STANDARD_INFO = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileStandardInfo,
            &mut info as *mut _ as *mut winapi::ctypes::c_void,
            size_of::<FILE_STANDARD_INFO>() as DWORD,
        )
    };
    if ok == 0 {
        return Err(win32_error("file.unreadable", "The file information could not be read"));
    }
    Ok(info)
}

fn basic_info(handle: HANDLE) -> SafeResult<FILE_BASIC_INFO> {
    let mut info: FILE_BASIC_INFO = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileBasicInfo,
            &mut info as *mut _ as *mut winapi::ctypes::c_void,
            size_of::<FILE_BASIC_INFO>() as DWORD,
        )
    };
    if ok == 0 {
        return Err(win32_error("file.unreadable", "The file timestamps could not be read"));
    }
    Ok(info)
}

fn file_id(handle: HANDLE) -> SafeResult<String> {
    let mut info: FILE_ID_INFO = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileIdInfo,
            &mut info as *mut _ as *mut winapi::ctypes::c_void,
            size_of::<FILE_ID_INFO>() as DWORD,
        )
    };
    if ok == 0 {
        return Err(win32_error("file.unreadable", "The file identity could not be read"));
    }
    Ok(format!(
        "win:{:016x}:{}",
        info.VolumeSerialNumber,
        hex::encode(info.FileId.Identifier)
    ))
}

fn ensure_disk(handle: HANDLE) -> SafeResult<()> {
    let kind = unsafe { GetFileType(handle) };
    if kind != FILE_TYPE_DISK {
        return Err(SafeError::new("file.not_file", "The path is not a disk file or folder"));
    }
    Ok(())
}

fn ensure_directory(handle: HANDLE) -> SafeResult<()> {
    ensure_disk(handle)?;
    check_not_reparse(handle)?;
    let info = standard_info(handle)?;
    if info.Directory == 0 {
        return Err(SafeError::new("workspace.root_invalid", "The path is not a directory"));
    }
    Ok(())
}

fn ensure_regular(handle: HANDLE) -> SafeResult<()> {
    ensure_disk(handle)?;
    check_not_reparse(handle)?;
    let info = standard_info(handle)?;
    if info.Directory != 0 {
        return Err(SafeError::new("file.not_file", "The path is a directory, not a file"));
    }
    Ok(())
}

fn meta_of(handle: HANDLE) -> SafeResult<Meta> {
    let standard = standard_info(handle)?;
    let basic = basic_info(handle)?;
    let id = file_id(handle)?;
    let end_of_file = unsafe { *standard.EndOfFile.QuadPart() };
    let size = if end_of_file < 0 {
        return Err(SafeError::new("file.unreadable", "The file size is invalid"));
    } else {
        end_of_file as u64
    };
    let mtime = unsafe { *basic.LastWriteTime.QuadPart() };
    Ok(Meta { id, size, mtime })
}

fn root_access(write: bool) -> DWORD {
    if write {
        GENERIC_READ | GENERIC_WRITE | FILE_TRAVERSE | SYNCHRONIZE
    } else {
        FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE
    }
}

fn open_abs_dir(path: &str, write: bool) -> SafeResult<OwnedHandle> {
    if path.is_empty() || path.contains('\0') {
        return Err(SafeError::new("workspace.root_invalid", "Path is invalid"));
    }
    if !path.starts_with("\\\\?\\") && path.starts_with("\\\\") {
        return Err(SafeError::new("path.unc", "UNC paths are not allowed"));
    }
    if !(path.as_bytes().get(1) == Some(&b':') || path.starts_with("\\\\?\\")) {
        return Err(SafeError::new("workspace.root_invalid", "Path must be absolute"));
    }
    let wide = wide_null(path);
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            root_access(write),
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            null_mut(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(win32_error("workspace.root_invalid", "The directory could not be opened"));
    }
    let owned = OwnedHandle(handle);
    ensure_directory(owned.0)?;
    Ok(owned)
}

fn nt_open_relative(
    parent: HANDLE,
    name: &str,
    desired: DWORD,
    share: DWORD,
    disposition: ULONG,
    options: ULONG,
) -> SafeResult<OwnedHandle> {
    let units = wide_units(name);
    if units.is_empty() || units.len() > 255 || units.contains(&0) {
        return Err(SafeError::new("path.invalid", "The file name is invalid"));
    }
    let mut us: UNICODE_STRING = unsafe { std::mem::zeroed() };
    us.Length = (units.len() * 2) as u16;
    us.MaximumLength = us.Length;
    us.Buffer = units.as_ptr() as *mut u16;
    let mut oa: OBJECT_ATTRIBUTES = unsafe { std::mem::zeroed() };
    oa.Length = size_of::<OBJECT_ATTRIBUTES>() as ULONG;
    oa.RootDirectory = parent;
    oa.ObjectName = &mut us;
    oa.Attributes = OBJ_CASE_INSENSITIVE;
    let mut io: IO_STATUS_BLOCK = unsafe { std::mem::zeroed() };
    let mut handle: HANDLE = null_mut();
    let status = unsafe {
        NtCreateFile(
            &mut handle,
            desired,
            &mut oa,
            &mut io,
            null_mut(),
            FILE_ATTRIBUTE_NORMAL,
            share,
            disposition,
            options,
            null_mut(),
            0,
        )
    };
    if status < 0 {
        return Err(map_status(status, "file.open_failed"));
    }
    Ok(OwnedHandle(handle))
}

fn open_child_dir(parent: HANDLE, name: &str, write: bool) -> SafeResult<OwnedHandle> {
    let directory_access = if write {
        root_access(true)
    } else {
        FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE
    };
    let owned = nt_open_relative(
        parent,
        name,
        directory_access,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        FILE_OPEN,
        FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT | FILE_DIRECTORY_FILE,
    )?;
    match ensure_directory(owned.0) {
        Ok(()) => Ok(owned),
        Err(error) => {
            if error.code == "workspace.root_invalid" {
                Err(SafeError::new("file.not_directory", "The path is not a directory"))
            } else {
                Err(error)
            }
        }
    }
}

fn open_file_relative(
    parent: HANDLE,
    name: &str,
    write: bool,
    delete: bool,
) -> SafeResult<OwnedHandle> {
    let mut desired = if write {
        GENERIC_READ | GENERIC_WRITE | SYNCHRONIZE
    } else {
        GENERIC_READ | SYNCHRONIZE
    };
    if delete {
        desired |= DELETE;
    }
    let owned = nt_open_relative(
        parent,
        name,
        desired,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        FILE_OPEN,
        FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT | FILE_NON_DIRECTORY_FILE,
    )?;
    ensure_regular(owned.0)?;
    Ok(owned)
}

fn create_file_relative(parent: HANDLE, name: &str) -> SafeResult<OwnedHandle> {
    let owned = nt_open_relative(
        parent,
        name,
        GENERIC_READ | GENERIC_WRITE | DELETE | SYNCHRONIZE,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        FILE_CREATE,
        FILE_SYNCHRONOUS_IO_NONALERT | FILE_NON_DIRECTORY_FILE,
    )?;
    ensure_regular(owned.0)?;
    Ok(owned)
}

fn open_root(root: &str, write: bool) -> SafeResult<OwnedHandle> {
    open_abs_dir(root, write).map_err(|error| {
        if error.code == "workspace.root_invalid" && error.message.contains("directory") {
            SafeError::new("workspace.root_invalid", "Workspace root is not a real directory")
        } else {
            error
        }
    })
}

fn duplicate_handle(handle: HANDLE) -> SafeResult<OwnedHandle> {
    let mut dup: HANDLE = null_mut();
    let ok = unsafe {
        DuplicateHandle(
            GetCurrentProcess(),
            handle,
            GetCurrentProcess(),
            &mut dup,
            0,
            FALSE,
            DUPLICATE_SAME_ACCESS,
        )
    };
    if ok == 0 {
        return Err(win32_error("file.open_failed", "The directory handle could not be duplicated"));
    }
    Ok(OwnedHandle(dup))
}

fn open_dir_beneath(root: &OwnedHandle, parents: &[String], write: bool) -> SafeResult<OwnedHandle> {
    let mut current = duplicate_handle(root.0)?;
    for segment in parents {
        let next = open_child_dir(current.0, segment, write)?;
        current = next;
    }
    Ok(current)
}

fn split_path(relative: &str) -> SafeResult<(Vec<String>, String)> {
    let segments = validate_relative_path(relative)?;
    let name = segments.last().cloned().unwrap_or_default();
    let parents = segments[..segments.len() - 1].to_vec();
    Ok((parents, name))
}

fn flush_directory(handle: HANDLE) -> SafeResult<()> {
    if injected_flush_failure() {
        return Err(SafeError::new("flush.failed", "Directory flush failed"));
    }
    if unsafe { FlushFileBuffers(handle) } == 0 {
        let code = unsafe { GetLastError() };
        let mapped = if code == 1 || code == 50 { "flush.unsupported" } else { "flush.failed" };
        return Err(SafeError::new(mapped, "The directory could not be flushed"));
    }
    Ok(())
}

fn flush_file(handle: HANDLE) -> SafeResult<()> {
    if unsafe { FlushFileBuffers(handle) } == 0 {
        return Err(win32_error("flush.failed", "The file could not be flushed"));
    }
    Ok(())
}

fn seek_start(handle: HANDLE) -> SafeResult<()> {
    let zero: LARGE_INTEGER = unsafe { std::mem::zeroed() };
    if unsafe { SetFilePointerEx(handle, zero, null_mut(), 0) } == 0 {
        return Err(win32_error("file.unreadable", "The file pointer could not be reset"));
    }
    Ok(())
}

fn read_bytes(handle: HANDLE, limit: usize) -> SafeResult<Vec<u8>> {
    seek_start(handle)?;
    let mut data = Vec::new();
    let mut buffer = [0u8; 16 * 1024];
    loop {
        let remaining = limit.saturating_add(1).saturating_sub(data.len());
        if remaining == 0 {
            return Err(SafeError::new("file.too_large", "The file is too large"));
        }
        let want = remaining.min(buffer.len()) as DWORD;
        let mut read: DWORD = 0;
        let ok = unsafe {
            ReadFile(
                handle,
                buffer.as_mut_ptr() as *mut winapi::ctypes::c_void,
                want,
                &mut read,
                null_mut(),
            )
        };
        if ok == 0 {
            return Err(win32_error("file.unreadable", "The file could not be read"));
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

fn write_bytes(handle: HANDLE, data: &[u8]) -> SafeResult<()> {
    let mut offset = 0usize;
    while offset < data.len() {
        let want = (data.len() - offset).min(u32::MAX as usize) as DWORD;
        let mut written: DWORD = 0;
        let ok = unsafe {
            WriteFile(
                handle,
                data[offset..].as_ptr() as *const winapi::ctypes::c_void,
                want,
                &mut written,
                null_mut(),
            )
        };
        if ok == 0 {
            return Err(win32_error("file.write_failed", "The file could not be written"));
        }
        if written == 0 {
            return Err(SafeError::new("file.write_failed", "The file write was short"));
        }
        offset += written as usize;
    }
    Ok(())
}

fn raw_info(handle: HANDLE, limit: usize, with_content: bool) -> SafeResult<FileInfo> {
    ensure_regular(handle)?;
    let before = meta_of(handle)?;
    if before.size > limit as u64 {
        return Err(SafeError::new("file.too_large", "The file is larger than the limit"));
    }
    let bytes = read_bytes(handle, limit)?;
    let after = meta_of(handle)?;
    if before.id != after.id
        || before.size != after.size
        || before.mtime != after.mtime
        || after.size != bytes.len() as u64
    {
        return Err(SafeError::new("file.unstable", "The file changed while it was being read"));
    }
    let hash = sha256_hex(&bytes);
    let content = if with_content {
        match String::from_utf8(bytes) {
            Ok(text) => Some(text),
            Err(_) => return Err(SafeError::new("file.binary", "The file is not valid UTF-8 text")),
        }
    } else {
        None
    };
    Ok(FileInfo {
        hash,
        size: before.size as i64,
        id: before.id,
        mode: 0,
        content,
    })
}

fn dispose_handle(handle: HANDLE) -> bool {
    let mut disposition: FILE_DISPOSITION_INFO = unsafe { std::mem::zeroed() };
    disposition.DeleteFile = TRUE as BOOLEAN;
    let ok = unsafe {
        SetFileInformationByHandle(
            handle,
            FileDispositionInfo,
            &mut disposition as *mut _ as *mut winapi::ctypes::c_void,
            size_of::<FILE_DISPOSITION_INFO>() as DWORD,
        )
    };
    ok != 0
}

fn temp_name() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{}{}-{}-{}", TEMP_PREFIX, std::process::id(), nanos, counter)
}

fn rename_relative(
    source: HANDLE,
    parent: HANDLE,
    target: &str,
    replace: bool,
) -> SafeResult<()> {
    let units = wide_units(target);
    if units.is_empty() || units.len() > 255 || units.contains(&0) {
        return Err(SafeError::new("path.invalid", "The target file name is invalid"));
    }
    let header = std::mem::offset_of!(FILE_RENAME_INFORMATION, FileName);
    let bytes = header + units.len() * 2;
    let words = (bytes + 7) / 8;
    let mut storage = vec![0u64; words];
    let ptr = storage.as_mut_ptr() as *mut FILE_RENAME_INFORMATION;
    unsafe {
        (*ptr).ReplaceIfExists = if replace { 1 } else { 0 };
        (*ptr).RootDirectory = parent;
        (*ptr).FileNameLength = (units.len() * 2) as ULONG;
        let name_ptr = std::ptr::addr_of_mut!((*ptr).FileName) as *mut u16;
        std::ptr::copy_nonoverlapping(units.as_ptr(), name_ptr, units.len());
    }
    let status = unsafe {
        let mut io: IO_STATUS_BLOCK = std::mem::zeroed();
        NtSetInformationFile(
            source,
            &mut io,
            storage.as_mut_ptr() as *mut winapi::ctypes::c_void,
            bytes as ULONG,
            ntapi::ntioapi::FileRenameInformation,
        )
    };
    if status < 0 {
        return Err(map_status(status, "file.write_failed"));
    }
    Ok(())
}

fn open_recovery_dir(path: &str) -> SafeResult<OwnedHandle> {
    if path.is_empty() || path.contains('\0') {
        return Err(SafeError::new("recovery.invalid_dir", "Recovery directory is invalid"));
    }
    if !(path.as_bytes().get(1) == Some(&b':') || path.starts_with("\\\\?\\")) {
        return Err(SafeError::new("recovery.invalid_dir", "Recovery directory must be absolute"));
    }
    match open_abs_dir(path, true) {
        Ok(handle) => Ok(handle),
        Err(error) if error.code == "workspace.root_invalid" || error.code == "file.not_found" => {
            let wide = wide_null(path);
            let created = unsafe { CreateDirectoryW(wide.as_ptr(), null_mut()) };
            if created == 0 {
                let last = unsafe { GetLastError() };
                if last != 183 {
                    return Err(SafeError::new("recovery.dir_failed", "Recovery directory could not be created"));
                }
            }
            open_abs_dir(path, true)
                .map_err(|_| SafeError::new("recovery.invalid_dir", "Recovery directory is invalid"))
        }
        Err(error) => Err(error),
    }
}

fn scan_usage_dir(path: &str) -> SafeResult<(u64, u32)> {
    let entries = std::fs::read_dir(path)
        .map_err(|_| SafeError::new("recovery.scan_failed", "Recovery usage could not be read"))?;
    let mut bytes = 0u64;
    let mut files = 0u32;
    for entry in entries {
        let entry = entry
            .map_err(|_| SafeError::new("recovery.scan_failed", "Recovery usage could not be read"))?;
        let meta = std::fs::symlink_metadata(entry.path())
            .map_err(|_| SafeError::new("recovery.scan_failed", "Recovery usage could not be read"))?;
        if meta.file_type().is_file() {
            bytes = bytes.saturating_add(meta.len());
            files = files.saturating_add(1);
        }
    }
    Ok((bytes, files))
}

pub fn probe(root: &str, recovery_dir: &str) -> SafeResult<Capability> {
    let root_handle = open_root(root, true)?;
    flush_directory(root_handle.0)?;
    let recovery_handle = open_recovery_dir(recovery_dir)?;
    flush_directory(recovery_handle.0)?;
    Ok(Capability {
        platform: "win32".to_owned(),
        flush: true,
    })
}

pub fn read_file(root: &str, relative: &str, limit: usize) -> SafeResult<FileInfo> {
    let root_handle = open_root(root, false)?;
    let (parents, name) = split_path(relative)?;
    let parent = open_dir_beneath(&root_handle, &parents, false)?;
    let file = open_file_relative(parent.0, &name, false, false)?;
    raw_info(file.0, limit, true)
}

pub fn inspect_file(root: &str, relative: &str) -> SafeResult<FileInfo> {
    let root_handle = open_root(root, false)?;
    let (parents, name) = split_path(relative)?;
    let parent = open_dir_beneath(&root_handle, &parents, false)?;
    let file = open_file_relative(parent.0, &name, false, false)?;
    raw_info(file.0, 256 * 1024, false)
}

pub fn create_file(root: &str, relative: &str, content: &[u8], _mode: u32) -> SafeResult<FileInfo> {
    let root_handle = open_root(root, true)?;
    let (parents, name) = split_path(relative)?;
    let parent = open_dir_beneath(&root_handle, &parents, true)?;
    let file = create_file_relative(parent.0, &name)?;
    let outcome = (|| -> SafeResult<FileInfo> {
        write_bytes(file.0, content)?;
        flush_file(file.0)?;
        raw_info(file.0, 256 * 1024, false)
    })();
    let info = match outcome {
        Ok(info) => info,
        Err(error) => {
            dispose_handle(file.0);
            drop(file);
            return Err(error);
        }
    };
    drop(file);
    if let Err(error) = flush_directory(parent.0) {
        if let Ok(cleanup) = open_file_relative(parent.0, &name, true, true) {
            dispose_handle(cleanup.0);
        }
        return Err(error);
    }
    let verify = open_file_relative(parent.0, &name, false, false)?;
    let checked = raw_info(verify.0, 256 * 1024, false)?;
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
    let root_handle = open_root(root, true)?;
    let (parents, name) = split_path(relative)?;
    let parent = open_dir_beneath(&root_handle, &parents, true)?;
    let first = open_file_relative(parent.0, &name, false, false)?;
    let first_info = raw_info(first.0, 256 * 1024, false)?;
    let first_meta = meta_of(first.0)?;
    drop(first);
    if first_info.hash != expected_hash {
        return Err(SafeError::new(
            "file.changed_conflict",
            "The file changed after it was planned",
        ));
    }
    let temp_name_str = temp_name();
    let temp = create_file_relative(parent.0, &temp_name_str)?;
    let temp_info = (|| -> SafeResult<FileInfo> {
        write_bytes(temp.0, content)?;
        flush_file(temp.0)?;
        raw_info(temp.0, 256 * 1024, false)
    })();
    let temp_info = match temp_info {
        Ok(info) => info,
        Err(error) => {
            dispose_handle(temp.0);
            drop(temp);
            return Err(error);
        }
    };
    let temp_meta = meta_of(temp.0)?;
    let check = match open_file_relative(parent.0, &name, false, false) {
        Ok(handle) => handle,
        Err(error) => {
            dispose_handle(temp.0);
            drop(temp);
            return Err(error);
        }
    };
    let check_info = raw_info(check.0, 256 * 1024, false);
    let check_meta = meta_of(check.0);
    drop(check);
    let (check_info, check_meta) = match (check_info, check_meta) {
        (Ok(info), Ok(meta)) => (info, meta),
        _ => {
            dispose_handle(temp.0);
            drop(temp);
            return Err(SafeError::new("file.changed_conflict", "The file changed before commit"));
        }
    };
    if check_meta.id != first_meta.id
        || check_meta.size != first_meta.size
        || check_meta.mtime != first_meta.mtime
        || check_info.hash != first_info.hash
    {
        dispose_handle(temp.0);
        drop(temp);
        return Err(SafeError::new(
            "file.changed_conflict",
            "The file changed before the edit was committed",
        ));
    }
    if let Err(error) = rename_relative(temp.0, parent.0, &name, true) {
        dispose_handle(temp.0);
        drop(temp);
        return Err(error);
    }
    drop(temp);
    flush_directory(parent.0)?;
    let verify = open_file_relative(parent.0, &name, false, false)?;
    let checked = raw_info(verify.0, 256 * 1024, false)?;
    if checked.id != temp_meta.id
        || checked.id != temp_info.id
        || checked.hash != temp_info.hash
        || checked.size != temp_info.size
    {
        return Err(SafeError::new("file.verify_failed", "The edited file did not verify"));
    }
    Ok(checked)
}

pub fn delete_file(root: &str, relative: &str, expected_hash: &str) -> SafeResult<bool> {
    let root_handle = open_root(root, true)?;
    let (parents, name) = split_path(relative)?;
    let parent = open_dir_beneath(&root_handle, &parents, true)?;
    let first = open_file_relative(parent.0, &name, false, true)?;
    let first_info = raw_info(first.0, 256 * 1024, false)?;
    let first_meta = meta_of(first.0)?;
    if first_info.hash != expected_hash {
        drop(first);
        return Err(SafeError::new(
            "file.changed_conflict",
            "The file changed after it was planned",
        ));
    }
    let check = open_file_relative(parent.0, &name, false, false)?;
    let check_info = raw_info(check.0, 256 * 1024, false)?;
    let check_meta = meta_of(check.0)?;
    drop(check);
    if check_meta.id != first_meta.id
        || check_meta.size != first_meta.size
        || check_meta.mtime != first_meta.mtime
        || check_info.hash != first_info.hash
    {
        drop(first);
        return Err(SafeError::new(
            "file.changed_conflict",
            "The file changed before it was deleted",
        ));
    }
    if !dispose_handle(first.0) {
        drop(first);
        return Err(SafeError::new("file.write_failed", "The file could not be deleted"));
    }
    drop(first);
    flush_directory(parent.0)?;
    match open_file_relative(parent.0, &name, false, false) {
        Ok(_) => Err(SafeError::new("file.verify_failed", "The deleted file is still visible")),
        Err(error) if error.code == "file.not_found" => Ok(true),
        Err(_) => Err(SafeError::new("file.verify_failed", "The deletion could not be verified")),
    }
}

pub fn recovery_usage(recovery_dir: &str) -> SafeResult<RecoveryUsage> {
    let _dir = open_recovery_dir(recovery_dir)?;
    let (bytes, files) = scan_usage_dir(recovery_dir)?;
    Ok(RecoveryUsage {
        bytes: bytes.min(i64::MAX as u64) as i64,
        files,
    })
}

pub fn acquire_recovery_gate(recovery_dir: &str) -> SafeResult<RecoveryGateInner> {
    let dir = open_recovery_dir(recovery_dir)?;
    let lock = match nt_open_relative(
        dir.0,
        ".recovery.lock",
        GENERIC_READ | GENERIC_WRITE | SYNCHRONIZE,
        FILE_SHARE_READ,
        FILE_OPEN_IF,
        FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT | FILE_NON_DIRECTORY_FILE,
    ) {
        Ok(handle) => handle,
        Err(error) => {
            if error.code == "file.changed_conflict" {
                return Err(SafeError::new("lock.busy", "Another recovery process holds the lock"));
            }
            return Err(SafeError::new("lock.failed", "The recovery lock could not be opened"));
        }
    };
    ensure_regular(lock.0)?;
    let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        LockFileEx(
            lock.0,
            LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
            0,
            u32::MAX,
            u32::MAX,
            &mut overlapped,
        )
    };
    if ok == 0 {
        let code = unsafe { GetLastError() };
        let mapped = if code == 32 || code == 33 { "lock.busy" } else { "lock.failed" };
        return Err(SafeError::new(mapped, "The recovery lock could not be acquired"));
    }
    Ok(RecoveryGateInner {
        dir: Some(dir),
        lock: Some(lock),
    })
}

pub fn claim_recovering(recovery_dir: &str, change_id: &str) -> SafeResult<()> {
    validate_change_id(change_id)?;
    let dir = open_recovery_dir(recovery_dir)?;
    let source_name = format!("{}.intent", change_id);
    let target_name = format!("{}.recovering", change_id);
    let source = match open_file_relative(dir.0, &source_name, true, true) {
        Ok(handle) => handle,
        Err(error) if error.code == "file.not_found" => {
            return Err(SafeError::new("recovery.intent_missing", "The recovery intent does not exist"));
        }
        Err(error) => return Err(error),
    };
    let units = wide_units(&target_name);
    let header = std::mem::offset_of!(FILE_RENAME_INFORMATION, FileName);
    let bytes = header + units.len() * 2;
    let words = (bytes + 7) / 8;
    let mut storage = vec![0u64; words];
    let ptr = storage.as_mut_ptr() as *mut FILE_RENAME_INFORMATION;
    unsafe {
        (*ptr).ReplaceIfExists = 0;
        (*ptr).RootDirectory = dir.0;
        (*ptr).FileNameLength = (units.len() * 2) as ULONG;
        let name_ptr = std::ptr::addr_of_mut!((*ptr).FileName) as *mut u16;
        std::ptr::copy_nonoverlapping(units.as_ptr(), name_ptr, units.len());
    }
    let status = unsafe {
        let mut io: IO_STATUS_BLOCK = std::mem::zeroed();
        NtSetInformationFile(
            source.0,
            &mut io,
            storage.as_mut_ptr() as *mut winapi::ctypes::c_void,
            bytes as ULONG,
            ntapi::ntioapi::FileRenameInformation,
        )
    };
    drop(source);
    if status < 0 {
        let mapped = map_status(status, "recovery.claim_failed");
        if mapped.code == "file.exists" || mapped.code == "file.changed_conflict" {
            return Err(SafeError::new(
                "recovery.already_claimed",
                "A recovering file already exists",
            ));
        }
        return Err(mapped);
    }
    flush_directory(dir.0)?;
    Ok(())
}

pub fn write_recovery_file(
    recovery_dir: &str,
    name: &str,
    data: &[u8],
    _mode: u32,
) -> SafeResult<FileInfo> {
    validate_recovery_name(name)?;
    let dir = open_recovery_dir(recovery_dir)?;
    let (used, _) = scan_usage_dir(recovery_dir)?;
    let new_size = data.len() as u64;
    if new_size > RECOVERY_CAP || used.saturating_add(new_size) > RECOVERY_CAP {
        return Err(SafeError::new(
            "recovery.cap_exceeded",
            "The recovery store reached its 64 MiB limit",
        ));
    }
    let file = match create_file_relative(dir.0, name) {
        Ok(handle) => handle,
        Err(error) if error.code == "file.exists" => {
            return Err(SafeError::new(
                "recovery.exists",
                "The recovery file already exists",
            ));
        }
        Err(error) => return Err(error),
    };
    let outcome = (|| -> SafeResult<FileInfo> {
        write_bytes(file.0, data)?;
        flush_file(file.0)?;
        raw_info(file.0, 256 * 1024 * 1024, false)
    })();
    let info = match outcome {
        Ok(info) => info,
        Err(error) => {
            dispose_handle(file.0);
            drop(file);
            return Err(error);
        }
    };
    if let Err(error) = flush_directory(dir.0) {
        dispose_handle(file.0);
        drop(file);
        return Err(error);
    }
    drop(file);
    let verify = open_file_relative(dir.0, name, false, false)?;
    let checked = raw_info(verify.0, 256 * 1024 * 1024, false)?;
    if checked.hash != info.hash || checked.size != info.size || checked.id != info.id {
        return Err(SafeError::new("recovery.verify_failed", "The recovery file did not verify"));
    }
    Ok(checked)
}
