use napi_derive::napi;

#[napi(object)]
pub struct FileInfo {
    pub hash: String,
    pub size: i64,
    pub id: String,
    pub mode: u32,
    pub content: Option<String>,
}

#[napi(object)]
pub struct Capability {
    pub platform: String,
    pub flush: bool,
}

#[napi(object)]
pub struct RecoveryUsage {
    pub bytes: i64,
    pub files: u32,
}
