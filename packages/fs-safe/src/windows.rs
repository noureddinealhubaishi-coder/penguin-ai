use crate::error::{attach_cleanup, CleanupStatus, SafeError, SafeResult};
use crate::hooks;
use crate::model::{Capability, FileInfo, RecoveryUsage};
use crate::path::{
    check_windows_drive_type, validate_change_id, validate_recovery_name, validate_relative_path,
    validate_windows_local_abs_dir, validate_windows_local_abs_dir_text, DirRole,
};
use ntapi::ntioapi::{
    FileDirectoryInformation, FILE_CREATE, FILE_DIRECTORY_FILE, FILE_DIRECTORY_INFORMATION,
    FILE_NON_DIRECTORY_FILE, FILE_OPEN, FILE_OPEN_IF, FILE_OPEN_REPARSE_POINT,
    FILE_RENAME_INFORMATION, FILE_SYNCHRONOUS_IO_NONALERT, IO_STATUS_BLOCK, NtCreateFile,
    NtQueryDirectoryFile, NtSetInformationFile,
};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::mem::size_of;
use std::os::windows::ffi::OsStrExt;
use std::ptr::null_mut;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::thread::ThreadId;
use std::time::{SystemTime, UNIX_EPOCH};
use winapi::shared::minwindef::{DWORD, FALSE, TRUE};
use winapi::shared::ntdef::{
    BOOLEAN, HANDLE, LARGE_INTEGER, NTSTATUS, OBJECT_ATTRIBUTES, OBJ_CASE_INSENSITIVE, ULONG,
    UNICODE_STRING,
};
use winapi::shared::ntstatus::{
    STATUS_ACCESS_DENIED, STATUS_DELETE_PENDING, STATUS_FILE_IS_A_DIRECTORY,
    STATUS_IO_REPARSE_TAG_NOT_HANDLED, STATUS_NO_MORE_FILES, STATUS_NOT_A_DIRECTORY,
    STATUS_NO_SUCH_FILE, STATUS_OBJECT_NAME_COLLISION, STATUS_OBJECT_NAME_NOT_FOUND,
    STATUS_OBJECT_PATH_INVALID, STATUS_OBJECT_PATH_NOT_FOUND, STATUS_OBJECT_PATH_SYNTAX_BAD,
    STATUS_REPARSE_POINT_ENCOUNTERED, STATUS_SHARING_VIOLATION,
};
use winapi::um::errhandlingapi::GetLastError;
use winapi::um::fileapi::{
    CreateDirectoryW, CreateFileW, FlushFileBuffers, GetDriveTypeW, GetFileType, LockFileEx,
    ReadFile, SetFileInformationByHandle, SetFilePointerEx, UnlockFileEx, WriteFile,
    FILE_BASIC_INFO, FILE_DISPOSITION_INFO, FILE_ID_INFO, FILE_STANDARD_INFO, OPEN_EXISTING,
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
    DELETE, DUPLICATE_SAME_ACCESS, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL,
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE,
    FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TRAVERSE, GENERIC_READ, GENERIC_WRITE, SYNCHRONIZE,
};

const RECOVERY_CAP: u64 = 64 * 1024 * 1024;
const TEMP_PREFIX: &str = ".penguin-fs-tmp-";
static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, PartialEq, Eq, Hash, Debug)]
struct GateKey(String);

struct GateLock {
    dir: Option<OwnedHandle>,
    lock: Option<OwnedHandle>,
}

impl GateLock {
    fn release(&mut self) -> Result<(), ()> {
        let mut failed = hooks::enabled("PENGUIN_FS_SAFE_TEST_FAIL_LOCK_RELEASE");
        if let Some(lock) = self.lock.take() {
            let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
            if unsafe { UnlockFileEx(lock.raw(), 0, u32::MAX, u32::MAX, &mut overlapped) } == 0 {
                failed = true;
            }
            if !lock.close_checked() {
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
        release_gate_key(self.key.clone());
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

const INVALID_HANDLE_USIZE: usize = usize::MAX;

struct OwnedHandle(usize);

impl OwnedHandle {
    fn new(handle: HANDLE) -> Self {
        Self(handle as usize)
    }

    fn get(&self) -> HANDLE {
        self.0 as HANDLE
    }

    fn raw(&self) -> HANDLE {
        self.get()
    }

    fn close_checked(mut self) -> bool {
        let handle = self.get();
        self.0 = INVALID_HANDLE_USIZE;
        unsafe { CloseHandle(handle) != 0 }
    }
}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if self.0 != INVALID_HANDLE_USIZE && self.0 != 0 {
            unsafe {
                CloseHandle(self.get());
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

pub struct StageError {
    pub error: SafeError,
    pub file_flush: bool,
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
    hooks::enabled("PENGUIN_FS_SAFE_TEST_FAIL_DIRECTORY_FLUSH")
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

fn open_abs_dir(path: &str, role: DirRole, write: bool) -> SafeResult<OwnedHandle> {
    // All textual rules run before any OS call. Only then is the drive type probed.
    let drive_root = validate_windows_local_abs_dir_text(path, role)?;
    let drive_wide = wide_null(&drive_root);
    let drive_type = unsafe { GetDriveTypeW(drive_wide.as_ptr()) };
    check_windows_drive_type(&drive_root, role, Some(drive_type))?;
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
        let default_code = match role {
            DirRole::WorkspaceRoot => "workspace.root_invalid",
            DirRole::RecoveryDir => "recovery.invalid_dir",
        };
        return Err(win32_error(default_code, "The directory could not be opened"));
    }
    let owned = OwnedHandle::new(handle);
    match ensure_directory(owned.get()) {
        Ok(()) => Ok(owned),
        Err(error) => {
            if role == DirRole::RecoveryDir && error.code == "workspace.root_invalid" {
                Err(SafeError::new(
                    "recovery.invalid_dir",
                    "Recovery directory is not a real directory",
                ))
            } else {
                Err(error)
            }
        }
    }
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
    Ok(OwnedHandle::new(handle))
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
    match ensure_directory(owned.get()) {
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
    ensure_regular(owned.get())?;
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
    ensure_regular(owned.get())?;
    Ok(owned)
}

fn open_root(root: &str, write: bool) -> SafeResult<OwnedHandle> {
    open_abs_dir(root, DirRole::WorkspaceRoot, write).map_err(|error| {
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
    Ok(OwnedHandle::new(dup))
}

fn open_dir_beneath(root: &OwnedHandle, parents: &[String], write: bool) -> SafeResult<OwnedHandle> {
    let mut current = duplicate_handle(root.raw())?;
    for segment in parents {
        let next = open_child_dir(current.raw(), segment, write)?;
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

fn flush_parent_directory(handle: HANDLE) -> SafeResult<()> {
    if hooks::enabled("PENGUIN_FS_SAFE_TEST_FAIL_PARENT_FLUSH") {
        return Err(SafeError::new(
            "flush.failed",
            "Parent directory flush failed (injected)",
        ));
    }
    if unsafe { FlushFileBuffers(handle) } == 0 {
        let code = unsafe { GetLastError() };
        let mapped = if code == 1 || code == 50 {
            "flush.unsupported"
        } else {
            "flush.failed"
        };
        return Err(SafeError::new(
            mapped,
            format!("The parent directory could not be flushed (win32 {})", code),
        ));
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
    if before.id != after.id || before.size != after.size || before.mtime != after.mtime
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

/// Windows cleanup guard: on every exit path it disposes then closes the owned handle, but
/// only when the name still has the same file_id as the handle. If the identity changed it
/// leaves the file alone and reports `SkippedChanged`.
struct CleanupGuard {
    parent: HANDLE,
    name: String,
    handle: Option<OwnedHandle>,
    identity: Option<String>,
    armed: bool,
}

impl CleanupGuard {
    fn new(parent: HANDLE, name: &str, handle: OwnedHandle) -> Self {
        Self {
            parent,
            name: name.to_owned(),
            handle: Some(handle),
            identity: None,
            armed: true,
        }
    }

    fn raw(&self) -> HANDLE {
        self.handle
            .as_ref()
            .map(|owned| owned.raw())
            .unwrap_or(INVALID_HANDLE_VALUE)
    }

    fn adopt(&mut self) -> SafeResult<()> {
        let handle = self.raw();
        self.identity = Some(file_id(handle)?);
        Ok(())
    }

    fn cleanup(&mut self) -> CleanupStatus {
        if !self.armed {
            return CleanupStatus::Ok;
        }
        self.armed = false;
        let owned = match self.handle.take() {
            Some(owned) => owned,
            None => return CleanupStatus::Ok,
        };
        let current = nt_open_relative(
            self.parent,
            &self.name,
            FILE_READ_ATTRIBUTES | SYNCHRONIZE,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            FILE_OPEN,
            FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT | FILE_NON_DIRECTORY_FILE,
        );
        let current = match current {
            Ok(handle) => handle,
            Err(error) if error.code == "file.not_found" => {
                let closed = owned.close_checked();
                return if closed {
                    CleanupStatus::Ok
                } else {
                    CleanupStatus::Failed("CloseHandle failed".to_owned())
                };
            }
            Err(error) => {
                let _ = owned.close_checked();
                return CleanupStatus::Failed(format!("identity open failed: {}", error.code));
            }
        };
        let current_id = file_id(current.raw());
        let close_current = current.close_checked();
        let current_id = match current_id {
            Ok(value) => value,
            Err(error) => {
                let _ = owned.close_checked();
                return CleanupStatus::Failed(format!("identity read failed: {}", error.code));
            }
        };
        let identity_matches = self.identity.as_deref() == Some(current_id.as_str());
        if !identity_matches {
            let close_owned = owned.close_checked();
            let mut status = CleanupStatus::SkippedChanged;
            if !close_current {
                status = CleanupStatus::Failed("CloseHandle failed".to_owned());
            }
            if !close_owned {
                status = CleanupStatus::Failed("CloseHandle failed".to_owned());
            }
            return status;
        }
        if hooks::enabled("PENGUIN_FS_SAFE_TEST_FAIL_CLEANUP") {
            let close_owned = owned.close_checked();
            let mut status = CleanupStatus::Failed("dispose: injected cleanup failure".to_owned());
            if !close_current || !close_owned {
                status = status.merge(CleanupStatus::Failed("CloseHandle failed".to_owned()));
            }
            return status;
        }
        let disposed = dispose_handle(owned.raw());
        let dispose_error = if disposed {
            None
        } else {
            Some(unsafe { GetLastError() })
        };
        let close_owned = owned.close_checked();
        let mut status = match dispose_error {
            Some(code) => CleanupStatus::Failed(format!("dispose: win32 {}", code)),
            None => CleanupStatus::Ok,
        };
        if !close_current || !close_owned {
            status = status.merge(CleanupStatus::Failed("CloseHandle failed".to_owned()));
        }
        status
    }

    /// Releases an armed guard after a successful commit: close without dispose.
    fn close_and_disarm(&mut self) -> CleanupStatus {
        if !self.armed {
            return CleanupStatus::Ok;
        }
        self.armed = false;
        match self.handle.take() {
            Some(owned) => {
                if owned.close_checked() {
                    CleanupStatus::Ok
                } else {
                    CleanupStatus::Failed("CloseHandle failed".to_owned())
                }
            }
            None => CleanupStatus::Ok,
        }
    }
}

impl Drop for CleanupGuard {
    fn drop(&mut self) {
        let _ = self.cleanup();
        // Ensure the handle is always closed even if cleanup took an early path without it.
        if let Some(owned) = self.handle.take() {
            let _ = owned.close_checked();
        }
    }
}

fn fail_cleanup_windows(guard: &mut CleanupGuard, error: SafeError) -> SafeError {
    let status = guard.cleanup();
    attach_cleanup(status, error)
}

fn stage_cleanup_windows(
    guard: &mut CleanupGuard,
    error: SafeError,
    file_flush: bool,
) -> StageError {
    let status = guard.cleanup();
    StageError {
        error: attach_cleanup(status, error),
        file_flush,
    }
}

fn parent_dir_path(path: &str) -> Option<String> {
    let idx = path.rfind('\\')?;
    if idx < 2 {
        return None;
    }
    let parent = &path[..idx];
    if parent.len() == 2 && parent.as_bytes()[1] == b':' {
        Some(format!("{}:\\", &parent[..1]))
    } else {
        Some(parent.to_owned())
    }
}

fn open_parent_dir(path: &str) -> SafeResult<OwnedHandle> {
    let parent = parent_dir_path(path).ok_or_else(|| {
        SafeError::new(
            "recovery.dir_failed",
            "Recovery directory has no valid parent directory",
        )
    })?;
    let wide = wide_null(&parent);
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            root_access(true),
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            null_mut(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(SafeError::new(
            "recovery.dir_failed",
            "Parent of the recovery directory is missing or invalid",
        ));
    }
    let owned = OwnedHandle::new(handle);
    ensure_directory(owned.raw()).map_err(|_| {
        SafeError::new(
            "recovery.dir_failed",
            "Parent of the recovery directory is not a real directory",
        )
    })?;
    Ok(owned)
}

fn open_recovery_dir(path: &str) -> SafeResult<OwnedHandle> {
    validate_windows_local_abs_dir(path, DirRole::RecoveryDir)?;
    match open_abs_dir(path, DirRole::RecoveryDir, true) {
        Ok(handle) => Ok(handle),
        Err(error) if error.code == "file.not_found" => {
            let wide = wide_null(path);
            let created = unsafe { CreateDirectoryW(wide.as_ptr(), null_mut()) };
            let mut created_by_us = false;
            if created != 0 {
                created_by_us = true;
            } else {
                let last = unsafe { GetLastError() };
                if last != 183 {
                    return Err(SafeError::new(
                        "recovery.dir_failed",
                        format!(
                            "Recovery directory could not be created; its parent must already exist (win32 {})",
                            last
                        ),
                    ));
                }
            }
            let handle = open_abs_dir(path, DirRole::RecoveryDir, true).map_err(|_| {
                SafeError::new("recovery.invalid_dir", "Recovery directory is invalid")
            })?;
            if created_by_us {
                let parent = match open_parent_dir(path) {
                    Ok(parent) => parent,
                    Err(_) => {
                        drop(handle);
                        let removed = std::fs::remove_dir(path).is_ok();
                        let error = SafeError::new(
                            "recovery.dir_failed",
                            "Parent of the recovery directory is missing or invalid",
                        );
                        if removed {
                            return Err(error);
                        }
                        return Err(attach_cleanup(
                            CleanupStatus::Failed("remove_dir failed".to_owned()),
                            error,
                        ));
                    }
                };
                if let Err(error) = flush_parent_directory(parent.raw()) {
                    drop(parent);
                    drop(handle);
                    if std::fs::remove_dir(path).is_ok() {
                        return Err(error);
                    }
                    return Err(attach_cleanup(
                        CleanupStatus::Failed("remove_dir failed".to_owned()),
                        error,
                    ));
                }
                drop(parent);
            }
            Ok(handle)
        }
        Err(error) => Err(error),
    }
}

fn test_pause_after_recovery_open() {
    let marker = match hooks::value("PENGUIN_FS_SAFE_TEST_PAUSE_AFTER_RECOVERY_OPEN") {
        Some(value) => value,
        None => return,
    };
    let dir = std::path::Path::new(&marker);
    if std::fs::write(dir.join("paused"), b"paused").is_err() {
        return;
    }
    let resume = dir.join("resume");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    while !resume.exists() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}

fn scan_usage_dir(handle: HANDLE) -> SafeResult<(u64, u32)> {
    let scan_error = || SafeError::new("recovery.scan_failed", "Recovery usage could not be read");
    let mut bytes = 0u64;
    let mut files = 0u32;
    let mut buffer = vec![0u64; 64 * 1024 / 8];
    let buffer_len = (buffer.len() * size_of::<u64>()) as ULONG;
    let header_size = std::mem::offset_of!(FILE_DIRECTORY_INFORMATION, FileName);
    let mut first = true;
    loop {
        let mut io: IO_STATUS_BLOCK = unsafe { std::mem::zeroed() };
        let status = unsafe {
            NtQueryDirectoryFile(
                handle,
                null_mut(),
                None,
                null_mut(),
                &mut io,
                buffer.as_mut_ptr() as *mut winapi::ctypes::c_void,
                buffer_len,
                FileDirectoryInformation,
                0,
                null_mut(),
                if first { 1 } else { 0 },
            )
        };
        first = false;
        if status == STATUS_NO_MORE_FILES || status == STATUS_NO_SUCH_FILE {
            break;
        }
        if status < 0 {
            return Err(scan_error());
        }
        let returned = io.Information;
        if returned == 0 {
            break;
        }
        let base = buffer.as_ptr() as *const u8;
        let mut offset = 0usize;
        loop {
            if offset + header_size > returned {
                return Err(scan_error());
            }
            let info = unsafe {
                std::ptr::read_unaligned(base.add(offset) as *const FILE_DIRECTORY_INFORMATION)
            };
            let name_units = info.FileNameLength as usize / 2;
            let name_bytes = name_units * 2;
            let name_start = offset + header_size;
            if name_start + name_bytes > returned {
                return Err(scan_error());
            }
            let name_ptr = unsafe { base.add(name_start) as *const u16 };
            let mut name = String::with_capacity(name_units);
            for index in 0..name_units {
                let unit = unsafe { std::ptr::read_unaligned(name_ptr.add(index)) };
                name.push(char::from_u32(unit as u32).unwrap_or('\u{fffd}'));
            }
            if name != "." && name != ".." {
                let attributes = info.FileAttributes;
                if attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
                    return Err(scan_error());
                }
                let size = unsafe { *info.EndOfFile.QuadPart() };
                if size < 0 {
                    return Err(scan_error());
                }
                bytes = bytes.saturating_add(size as u64);
                files = files.saturating_add(1);
            }
            let next = info.NextEntryOffset as usize;
            if next == 0 {
                break;
            }
            offset = offset.checked_add(next).ok_or_else(scan_error)?;
        }
    }
    Ok((bytes, files))
}

pub fn probe(root: &str, recovery_dir: &str) -> SafeResult<Capability> {
    // All textual checks for both directories run before any OS call.
    validate_windows_local_abs_dir(root, DirRole::WorkspaceRoot)?;
    validate_windows_local_abs_dir(recovery_dir, DirRole::RecoveryDir)?;
    let root_handle = open_root(root, true)?;
    flush_directory(root_handle.raw())?;
    let recovery_handle = open_recovery_dir(recovery_dir)?;
    flush_directory(recovery_handle.raw())?;
    Ok(Capability {
        platform: "win32".to_owned(),
        flush: true,
    })
}

pub fn read_file(root: &str, relative: &str, limit: usize) -> SafeResult<FileInfo> {
    let root_handle = open_root(root, false)?;
    let (parents, name) = split_path(relative)?;
    let parent = open_dir_beneath(&root_handle, &parents, false)?;
    let file = open_file_relative(parent.raw(), &name, false, false)?;
    raw_info(file.raw(), limit, true)
}

pub fn inspect_file(root: &str, relative: &str) -> SafeResult<FileInfo> {
    let root_handle = open_root(root, false)?;
    let (parents, name) = split_path(relative)?;
    let parent = open_dir_beneath(&root_handle, &parents, false)?;
    let file = open_file_relative(parent.raw(), &name, false, false)?;
    raw_info(file.raw(), 256 * 1024, false)
}

pub fn create_file(root: &str, relative: &str, content: &[u8], _mode: u32) -> SafeResult<FileInfo> {
    let root_handle = open_root(root, true)?;
    let (parents, name) = split_path(relative)?;
    let parent = open_dir_beneath(&root_handle, &parents, true)?;
    let file = create_file_relative(parent.raw(), &name)?;
    let mut guard = CleanupGuard::new(parent.raw(), &name, file);
    if guard.adopt().is_err() {
        return Err(fail_cleanup_windows(
            &mut guard,
            SafeError::new("file.unreadable", "The created file identity could not be read"),
        ));
    }
    if hooks::enabled("PENGUIN_FS_SAFE_TEST_FAIL_CREATE_AFTER_OPEN") {
        return Err(fail_cleanup_windows(
            &mut guard,
            SafeError::new(
                "file.write_failed",
                "Injected failure after file creation",
            ),
        ));
    }
    let handle = guard.raw();
    let outcome = (|| -> SafeResult<FileInfo> {
        write_bytes(handle, content)?;
        flush_file(handle)?;
        raw_info(handle, 256 * 1024, false)
    })();
    let info = match outcome {
        Ok(info) => info,
        Err(error) => return Err(fail_cleanup_windows(&mut guard, error)),
    };
    if let Err(error) = flush_directory(parent.raw()) {
        return Err(fail_cleanup_windows(&mut guard, error));
    }
    let close_status = guard.close_and_disarm();
    if !close_status.is_ok() {
        return Err(attach_cleanup(
            close_status,
            SafeError::new("file.write_failed", "The created file could not be closed"),
        ));
    }
    let verify = open_file_relative(parent.raw(), &name, false, false)?;
    let checked = raw_info(verify.raw(), 256 * 1024, false)?;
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
    let first = open_file_relative(parent.raw(), &name, false, false)?;
    let first_info = raw_info(first.raw(), 256 * 1024, false)?;
    let first_meta = meta_of(first.raw())?;
    drop(first);
    if first_info.hash != expected_hash {
        return Err(SafeError::new(
            "file.changed_conflict",
            "The file changed after it was planned",
        ));
    }
    let temp_name_str = temp_name();
    let temp_handle = create_file_relative(parent.raw(), &temp_name_str)?;
    let mut temp_guard = CleanupGuard::new(parent.raw(), &temp_name_str, temp_handle);
    if temp_guard.adopt().is_err() {
        return Err(fail_cleanup_windows(
            &mut temp_guard,
            SafeError::new("file.unreadable", "The temporary file identity could not be read"),
        ));
    }
    let temp_h = temp_guard.raw();
    let temp_info = (|| -> SafeResult<FileInfo> {
        write_bytes(temp_h, content)?;
        flush_file(temp_h)?;
        raw_info(temp_h, 256 * 1024, false)
    })();
    let temp_info = match temp_info {
        Ok(info) => info,
        Err(error) => return Err(fail_cleanup_windows(&mut temp_guard, error)),
    };
    if hooks::enabled("PENGUIN_FS_SAFE_TEST_FAIL_TEMP_META") {
        return Err(fail_cleanup_windows(
            &mut temp_guard,
            SafeError::new("file.unreadable", "Injected temporary metadata failure"),
        ));
    }
    let temp_meta = match meta_of(temp_guard.raw()) {
        Ok(meta) => meta,
        Err(error) => return Err(fail_cleanup_windows(&mut temp_guard, error)),
    };
    let check = match open_file_relative(parent.raw(), &name, false, false) {
        Ok(handle) => handle,
        Err(error) => return Err(fail_cleanup_windows(&mut temp_guard, error)),
    };
    let check_info = raw_info(check.raw(), 256 * 1024, false);
    let check_meta = meta_of(check.raw());
    drop(check);
    let (check_info, check_meta) = match (check_info, check_meta) {
        (Ok(info), Ok(meta)) => (info, meta),
        _ => {
            return Err(fail_cleanup_windows(
                &mut temp_guard,
                SafeError::new("file.changed_conflict", "The file changed before commit"),
            ));
        }
    };
    if check_meta.id != first_meta.id
        || check_meta.size != first_meta.size
        || check_meta.mtime != first_meta.mtime
        || check_info.hash != first_info.hash
    {
        return Err(fail_cleanup_windows(
            &mut temp_guard,
            SafeError::new(
                "file.changed_conflict",
                "The file changed before the edit was committed",
            ),
        ));
    }
    if let Err(error) = rename_relative(temp_guard.raw(), parent.raw(), &name, true) {
        return Err(fail_cleanup_windows(&mut temp_guard, error));
    }
    // Rename succeeded: the temp name now refers to the target, so disarm before any close.
    let close_status = temp_guard.close_and_disarm();
    if !close_status.is_ok() {
        return Err(attach_cleanup(
            close_status,
            SafeError::new("file.write_failed", "The temporary file could not be closed"),
        ));
    }
    flush_directory(parent.raw())?;
    let verify = open_file_relative(parent.raw(), &name, false, false)?;
    let checked = raw_info(verify.raw(), 256 * 1024, false)?;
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
    let first = open_file_relative(parent.raw(), &name, false, true)?;
    let first_info = raw_info(first.raw(), 256 * 1024, false)?;
    let first_meta = meta_of(first.raw())?;
    if first_info.hash != expected_hash {
        drop(first);
        return Err(SafeError::new(
            "file.changed_conflict",
            "The file changed after it was planned",
        ));
    }
    let check = open_file_relative(parent.raw(), &name, false, false)?;
    let check_info = raw_info(check.raw(), 256 * 1024, false)?;
    let check_meta = meta_of(check.raw())?;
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
    if !dispose_handle(first.raw()) {
        drop(first);
        return Err(SafeError::new("file.write_failed", "The file could not be deleted"));
    }
    drop(first);
    flush_directory(parent.raw())?;
    match open_file_relative(parent.raw(), &name, false, false) {
        Ok(_) => Err(SafeError::new("file.verify_failed", "The deleted file is still visible")),
        Err(error) if error.code == "file.not_found" => Ok(true),
        Err(_) => Err(SafeError::new("file.verify_failed", "The deletion could not be verified")),
    }
}

pub fn recovery_usage(recovery_dir: &str) -> SafeResult<RecoveryUsage> {
    let _gate = acquire_recovery_gate_locked(recovery_dir)?;
    let dir = open_recovery_dir(recovery_dir)?;
    let (bytes, files) = scan_usage_dir(dir.raw())?;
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
    let key = match file_id(dir.raw()) {
        Ok(id) => GateKey(id),
        Err(_) => {
            return Err(SafeError::new(
                "lock.failed",
                "The recovery lock identity could not be read",
            ));
        }
    };
    let current = std::thread::current().id();
    let mut state = lock_gate_state();
    if let Some(entry) = state.entries.get_mut(&key) {
        if entry.owner_thread == current {
            entry.depth = entry.depth.saturating_add(1);
            drop(dir);
            return Ok(RecoveryGateInner { key });
        }
        drop(dir);
        return Err(SafeError::new(
            "lock.busy",
            "Another recovery operation in this process holds the lock",
        ));
    }
    if state.poisoned.contains(&key) {
        drop(dir);
        return Err(SafeError::new(
            "lock.failed",
            "The recovery lock is unavailable after a failed release",
        ));
    }
    let lock = match nt_open_relative(
        dir.raw(),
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
    if ensure_regular(lock.raw()).is_err() {
        return Err(SafeError::new(
            "lock.failed",
            "The recovery lock is not a regular file",
        ));
    }
    let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        LockFileEx(
            lock.raw(),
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
        drop(lock);
        drop(dir);
        return Err(SafeError::new(mapped, "The recovery lock could not be acquired"));
    }
    state.entries.insert(
        key.clone(),
        GateEntry {
            owner_thread: current,
            depth: 1,
            lock: GateLock {
                dir: Some(dir),
                lock: Some(lock),
            },
        },
    );
    Ok(RecoveryGateInner { key })
}

pub fn claim_recovering(recovery_dir: &str, change_id: &str) -> SafeResult<()> {
    validate_change_id(change_id)?;
    let _gate = acquire_recovery_gate_locked(recovery_dir)?;
    let dir = open_recovery_dir(recovery_dir)?;
    let source_name = format!("{}.intent", change_id);
    let target_name = format!("{}.recovering", change_id);
    let source = match open_file_relative(dir.raw(), &source_name, true, true) {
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
        (*ptr).RootDirectory = dir.raw();
        (*ptr).FileNameLength = (units.len() * 2) as ULONG;
        let name_ptr = std::ptr::addr_of_mut!((*ptr).FileName) as *mut u16;
        std::ptr::copy_nonoverlapping(units.as_ptr(), name_ptr, units.len());
    }
    let status = unsafe {
        let mut io: IO_STATUS_BLOCK = std::mem::zeroed();
        NtSetInformationFile(
            source.raw(),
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
    flush_directory(dir.raw())?;
    Ok(())
}

pub fn write_recovery_stage(
    recovery_dir: &str,
    name: &str,
    data: &[u8],
    _mode: u32,
) -> Result<FileInfo, StageError> {
    let map_err = |error: SafeError| StageError {
        error,
        file_flush: false,
    };
    validate_recovery_name(name).map_err(map_err)?;
    let _gate = acquire_recovery_gate_locked(recovery_dir).map_err(map_err)?;
    let dir = open_recovery_dir(recovery_dir).map_err(map_err)?;
    test_pause_after_recovery_open();
    let (used, _) = scan_usage_dir(dir.raw()).map_err(map_err)?;
    let new_size = data.len() as u64;
    if new_size > RECOVERY_CAP || used.saturating_add(new_size) > RECOVERY_CAP {
        return Err(map_err(SafeError::new(
            "recovery.cap_exceeded",
            "The recovery store reached its 64 MiB limit",
        )));
    }
    let file = match create_file_relative(dir.raw(), name) {
        Ok(handle) => handle,
        Err(error) if error.code == "file.exists" => {
            return Err(map_err(SafeError::new(
                "recovery.exists",
                "The recovery file already exists",
            )));
        }
        Err(error) => return Err(map_err(error)),
    };
    let mut guard = CleanupGuard::new(dir.raw(), name, file);
    if guard.adopt().is_err() {
        return Err(stage_cleanup_windows(
            &mut guard,
            SafeError::new(
                "recovery.write_failed",
                "The recovery file identity could not be read",
            ),
            false,
        ));
    }
    let handle = guard.raw();
    if hooks::matches_suffix("PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_WRITE", name) {
        return Err(stage_cleanup_windows(
            &mut guard,
            SafeError::new("recovery.write_failed", "Injected recovery write failure"),
            false,
        ));
    }
    if let Err(error) = write_bytes(handle, data) {
        return Err(stage_cleanup_windows(&mut guard, error, false));
    }
    let file_flush = if hooks::matches_suffix("PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_FILE_FLUSH", name) {
        Err(SafeError::new(
            "flush.failed",
            "The file could not be flushed to disk (injected)",
        ))
    } else {
        flush_file(handle)
    };
    if let Err(error) = file_flush {
        return Err(stage_cleanup_windows(&mut guard, error, true));
    }
    let info = match raw_info(handle, 256 * 1024 * 1024, false) {
        Ok(info) => info,
        Err(error) => return Err(stage_cleanup_windows(&mut guard, error, false)),
    };
    if hooks::matches_suffix("PENGUIN_FS_SAFE_TEST_REPLACE_BEFORE_VERIFY", name) {
        let full = std::path::Path::new(recovery_dir).join(name);
        let _ = std::fs::remove_file(&full);
        let _ = std::fs::write(&full, b"REPLACED-BY-OTHER-WRITER");
    }
    let dir_flush = if hooks::matches_suffix("PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_DIR_FLUSH", name) {
        Err(SafeError::new("flush.failed", "Directory flush failed (injected)"))
    } else {
        flush_directory(dir.raw())
    };
    if let Err(error) = dir_flush {
        return Err(stage_cleanup_windows(&mut guard, error, false));
    }
    if hooks::matches_suffix("PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_VERIFY", name) {
        return Err(stage_cleanup_windows(
            &mut guard,
            SafeError::new(
                "recovery.verify_failed",
                "The recovery file could not be verified (injected)",
            ),
            false,
        ));
    }
    let verify = match open_file_relative(dir.raw(), name, false, false) {
        Ok(handle) => handle,
        Err(_) => {
            return Err(stage_cleanup_windows(
                &mut guard,
                SafeError::new("recovery.verify_failed", "The recovery file could not be verified"),
                false,
            ));
        }
    };
    let checked = raw_info(verify.raw(), 256 * 1024 * 1024, false);
    let verify_close = verify.close_checked();
    let checked = match checked {
        Ok(info) => info,
        Err(_) => {
            return Err(stage_cleanup_windows(
                &mut guard,
                SafeError::new("recovery.verify_failed", "The recovery file could not be verified"),
                false,
            ));
        }
    };
    if checked.hash != info.hash || checked.size != info.size || checked.id != info.id {
        let mut stage = stage_cleanup_windows(
            &mut guard,
            SafeError::new("recovery.verify_failed", "The recovery file did not verify"),
            false,
        );
        if !verify_close {
            stage.error = attach_cleanup(
                CleanupStatus::Failed("CloseHandle failed".to_owned()),
                stage.error,
            );
        }
        return Err(stage);
    }
    let close_status = guard.close_and_disarm();
    let mut final_status = close_status;
    if !verify_close {
        final_status = final_status.merge(CleanupStatus::Failed("CloseHandle failed".to_owned()));
    }
    if !final_status.is_ok() {
        return Err(StageError {
            error: attach_cleanup(
                final_status,
                SafeError::new(
                    "recovery.write_failed",
                    "The recovery file handle could not be closed",
                ),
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
