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
