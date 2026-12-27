//! Failure-injection hooks. They are compiled only with the `test-hooks` feature and have no
//! effect in the normal build.

#[cfg(feature = "test-hooks")]
pub fn enabled(name: &str) -> bool {
    std::env::var_os(name).is_some()
}

#[cfg(not(feature = "test-hooks"))]
pub fn enabled(_name: &str) -> bool {
    false
}

#[cfg(feature = "test-hooks")]
pub fn value(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

#[cfg(not(feature = "test-hooks"))]
pub fn value(_name: &str) -> Option<String> {
    None
}

#[cfg(feature = "test-hooks")]
pub fn matches_suffix(name: &str, candidate: &str) -> bool {
    value(name)
        .map(|suffix| candidate.ends_with(&suffix))
        .unwrap_or(false)
}

#[cfg(not(feature = "test-hooks"))]
pub fn matches_suffix(_name: &str, _candidate: &str) -> bool {
    false
}
