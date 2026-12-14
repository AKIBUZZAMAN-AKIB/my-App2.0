//! Durable JSON state files (registry, titles, asks, settings, rules…).
//!
//! R-13: these files used to be read with `read().ok().and_then(parse.ok())`
//! and written through one fixed `*.json.tmp` name with no fsync and no
//! writer lock. A corrupt file therefore loaded as "empty" and the next
//! persist silently overwrote it — the whole registry gone, no backup, no
//! warning. Two writers to the same path could also interleave on the shared
//! tmp file, and a stale snapshot could land after a newer one.
//!
//! The rules here:
//! * Writes go to a unique tmp file in the same directory, are fsynced,
//!   renamed over the destination, and the directory is fsynced — the file
//!   is always the old snapshot or the new one, never a torn mix.
//! * Writers to the same path are serialized per path, and
//!   [`with_path_lock`] lets a read-modify-write hold that lock across the
//!   whole cycle so snapshots cannot regress.
//! * A file that exists but does not parse is quarantined: moved aside to
//!   `<name>.corrupt-<timestamp>-<rand>` (bytes preserved), an error is
//!   logged, and a notice is queued for the app (`take_notices`). It is
//!   never silently treated as empty-and-overwritable.

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

fn path_locks() -> &'static Mutex<HashMap<PathBuf, Arc<Mutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lock_for(path: &Path) -> Arc<Mutex<()>> {
    // Canonicalize the parent (the file may not exist yet) so the same file
    // always maps to the same lock, symlinked directories included.
    let key = lock_key(path);
    let mut map = path_locks().lock().unwrap_or_else(|e| e.into_inner());
    map.entry(key).or_insert_with(|| Arc::new(Mutex::new(()))).clone()
}

thread_local! {
    /// Paths whose writer lock this thread already holds (depth per path),
    /// so nested `with_path_lock` on the same path is reentrant instead of
    /// deadlocking — e.g. `read_json` quarantining inside an RMW cycle.
    static HELD: std::cell::RefCell<HashMap<PathBuf, usize>> =
        std::cell::RefCell::new(HashMap::new());
}

fn lock_key(path: &Path) -> PathBuf {
    match (path.parent(), path.file_name()) {
        (Some(dir), Some(name)) => dir
            .canonicalize()
            .map(|d| d.join(name))
            .unwrap_or_else(|_| path.to_path_buf()),
        _ => path.to_path_buf(),
    }
}

/// Run `f` holding the per-path writer lock. Use around a whole
/// read-modify-write (or snapshot-and-write) cycle so a stale snapshot
/// cannot overwrite a newer one. Reentrant on the same thread/path.
pub fn with_path_lock<T>(path: &Path, f: impl FnOnce() -> T) -> T {
    let key = lock_key(path);
    let nested = HELD.with(|h| {
        let mut h = h.borrow_mut();
        match h.get_mut(&key) {
            Some(depth) => {
                *depth += 1;
                true
            }
            None => false,
        }
    });
    struct Release(PathBuf);
    impl Drop for Release {
        fn drop(&mut self) {
            HELD.with(|h| {
                let mut h = h.borrow_mut();
                if let Some(depth) = h.get_mut(&self.0) {
                    *depth -= 1;
                    if *depth == 0 {
                        h.remove(&self.0);
                    }
                }
            });
        }
    }
    if nested {
        let _release = Release(key);
        return f();
    }
    let lock = lock_for(path);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    HELD.with(|h| h.borrow_mut().insert(key.clone(), 1));
    let _release = Release(key);
    f()
}

fn notices() -> &'static Mutex<Vec<String>> {
    static NOTICES: OnceLock<Mutex<Vec<String>>> = OnceLock::new();
    NOTICES.get_or_init(|| Mutex::new(Vec::new()))
}

/// Quarantine notices for the app to surface (drained by the handle when an
/// event callback is attached).
pub fn take_notices() -> Vec<String> {
    std::mem::take(&mut *notices().lock().unwrap_or_else(|e| e.into_inner()))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Move a corrupt file aside, preserving its bytes — but only the exact
/// bytes the caller read (`expected`). The file is re-read under the
/// per-path writer lock and compared first (B5): if a fresh valid file
/// landed after the caller's corrupt read, it is left exactly where it is
/// and `None` is returned. Returns the quarantine path when the move (or
/// a copy, if the move fails) succeeded.
pub fn quarantine(path: &Path, why: &str, expected: &[u8]) -> Option<PathBuf> {
    with_path_lock(path, || {
        match std::fs::read(path) {
            Ok(current) if current == expected => {}
            // Changed (or gone) since the corrupt read: not ours to move.
            _ => return None,
        }
        let name = path.file_name()?.to_string_lossy().to_string();
        let rand = &uuid::Uuid::new_v4().simple().to_string()[..8];
        let dest = path.with_file_name(format!("{name}.corrupt-{}-{rand}", now_ms()));
        let moved = std::fs::rename(path, &dest).is_ok()
            || std::fs::copy(path, &dest).map(|_| ()).is_ok();
        if moved {
            tracing::error!(
                path = %path.display(),
                quarantine = %dest.display(),
                error = why,
                "state file is corrupt; quarantined instead of being treated as empty"
            );
            notices()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(format!(
                    "A saved state file ({name}) was damaged and has been set aside as {} so nothing was overwritten. The app started that part fresh.",
                    dest.file_name().unwrap_or_default().to_string_lossy()
                ));
            Some(dest)
        } else {
            tracing::error!(
                path = %path.display(),
                error = why,
                "state file is corrupt and could not be quarantined"
            );
            None
        }
    })
}

/// Read and parse a JSON state file. Missing file = `None` (fresh start).
/// Existing-but-unparseable = quarantined, then `None`. If the file
/// changed under us (quarantine declined to move someone else's fresh
/// file), the new content is read instead of reporting "empty".
pub fn read_json<T: for<'de> serde::Deserialize<'de>>(path: &Path) -> Option<T> {
    for _ in 0..3 {
        let bytes = match std::fs::read(path) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
            Err(e) => {
                tracing::error!(path = %path.display(), error = %e, "state file could not be read");
                return None;
            }
        };
        match serde_json::from_slice::<T>(&bytes) {
            Ok(v) => return Some(v),
            Err(e) => {
                if quarantine(path, &e.to_string(), &bytes).is_some() {
                    return None;
                }
                // The bytes on disk are no longer the corrupt ones we
                // read: loop and parse what is there now. If they are
                // still corrupt-but-unmovable, the next pass quarantines
                // or gives up after the bounded retries.
                if std::fs::read(path).map(|b| b == bytes).unwrap_or(false) {
                    return None;
                }
            }
        }
    }
    None
}

/// Atomically replace `path` with `bytes` (unique tmp + fsync + rename +
/// directory fsync), serialized against other writers of the same path.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    with_path_lock(path, || write_atomic_locked(path, bytes))
}

/// [`write_atomic`] for a caller already holding [`with_path_lock`].
pub fn write_atomic_locked(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    write_atomic_mode_locked(path, bytes, None)
}

/// Like [`write_atomic`], with a unix mode applied to the tmp file before
/// the rename (the auth store: owner-only).
pub fn write_atomic_mode(path: &Path, bytes: &[u8], mode: Option<u32>) -> std::io::Result<()> {
    with_path_lock(path, || write_atomic_mode_locked(path, bytes, mode))
}

fn write_atomic_mode_locked(path: &Path, bytes: &[u8], mode: Option<u32>) -> std::io::Result<()> {
    let dir = path.parent().filter(|d| !d.as_os_str().is_empty());
    if let Some(dir) = dir {
        std::fs::create_dir_all(dir)?;
    }
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "state".into());
    let tmp = path.with_file_name(format!(
        ".{name}.tmp-{}-{}",
        std::process::id(),
        &uuid::Uuid::new_v4().simple().to_string()[..12]
    ));
    let result = (|| -> std::io::Result<()> {
        {
            let mut f = std::fs::File::create(&tmp)?;
            f.write_all(bytes)?;
            f.sync_all()?;
        }
        #[cfg(unix)]
        if let Some(mode) = mode {
            use std::os::unix::fs::PermissionsExt;
            if let Err(e) = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(mode)) {
                tracing::warn!(path = %tmp.display(), error = %e, "could not restrict state-file permissions");
            }
        }
        #[cfg(not(unix))]
        let _ = mode;
        std::fs::rename(&tmp, path)?;
        // The rename itself must survive a power loss.
        #[cfg(unix)]
        if let Some(dir) = dir {
            if let Ok(d) = std::fs::File::open(dir) {
                let _ = d.sync_all();
            }
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

/// Serialize `value` as pretty JSON and [`write_atomic`] it. Errors are
/// logged, not swallowed silently.
pub fn write_json<T: serde::Serialize>(path: &Path, value: &T) {
    match serde_json::to_vec_pretty(value) {
        Ok(bytes) => {
            if let Err(e) = write_atomic(path, &bytes) {
                tracing::error!(path = %path.display(), error = %e, "state file could not be written");
            }
        }
        Err(e) => {
            tracing::error!(path = %path.display(), error = %e, "state value could not be serialized");
        }
    }
}

/// [`write_json`] for a caller already holding [`with_path_lock`].
pub fn write_json_locked<T: serde::Serialize>(path: &Path, value: &T) {
    match serde_json::to_vec_pretty(value) {
        Ok(bytes) => {
            if let Err(e) = write_atomic_locked(path, &bytes) {
                tracing::error!(path = %path.display(), error = %e, "state file could not be written");
            }
        }
        Err(e) => {
            tracing::error!(path = %path.display(), error = %e, "state value could not be serialized");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(label: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("json-store-{label}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn corrupt_file_is_quarantined_not_overwritten() {
        let d = dir("corrupt");
        let path = d.join("registry.json");
        std::fs::write(&path, b"[{").unwrap();
        assert!(read_json::<Vec<serde_json::Value>>(&path).is_none());
        assert!(!path.exists(), "corrupt file moved aside");
        let names: Vec<String> = std::fs::read_dir(&d)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(names.len(), 1);
        assert!(names[0].contains(".corrupt-"), "{names:?}");
        assert!(!take_notices().is_empty(), "a notice is queued for the app");
        // Missing file is a fresh start, no quarantine, no notice.
        assert!(read_json::<Vec<serde_json::Value>>(&d.join("nope.json")).is_none());
        assert!(take_notices().is_empty());
        let _ = std::fs::remove_dir_all(&d);
    }

    /// B5: quarantine must only move the exact corrupt bytes that were
    /// read. If a fresh valid file landed in between, it stays put.
    #[test]
    fn quarantine_never_moves_a_fresh_valid_file() {
        let d = dir("quarantine-race");
        let path = d.join("registry.json");
        let corrupt = b"[{".to_vec();
        std::fs::write(&path, &corrupt).unwrap();
        // A writer lands a fresh valid file after our corrupt read.
        std::fs::write(&path, b"[{\"id\":\"fresh\"}]").unwrap();
        assert!(quarantine(&path, "stale corrupt read", &corrupt).is_none());
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "[{\"id\":\"fresh\"}]",
            "fresh valid file was quarantined away"
        );
        // The exact corrupt bytes still quarantine.
        std::fs::write(&path, &corrupt).unwrap();
        assert!(quarantine(&path, "corrupt", &corrupt).is_some());
        assert!(!path.exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn concurrent_writers_never_tear_and_rmw_does_not_regress() {
        let d = dir("race");
        let path = d.join("state.json");
        write_json(&path, &serde_json::json!({"n": 0}));
        let mut handles = Vec::new();
        for _ in 0..8 {
            let p = path.clone();
            handles.push(std::thread::spawn(move || {
                for _ in 0..25 {
                    with_path_lock(&p, || {
                        let v: serde_json::Value = read_json(&p).unwrap();
                        let n = v["n"].as_u64().unwrap() + 1;
                        write_atomic_locked(&p, serde_json::json!({"n": n}).to_string().as_bytes())
                            .unwrap();
                    });
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        let v: serde_json::Value = read_json(&path).unwrap();
        assert_eq!(v["n"], 200, "every increment landed exactly once");
        let _ = std::fs::remove_dir_all(&d);
    }
}
