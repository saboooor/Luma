use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use super::{
    sort_entries, DeleteBudget, DirectoryListing, FileEntry, MAX_DELETE_DEPTH, MAX_DELETE_ENTRIES,
    MAX_DIRECTORY_ENTRIES, MAX_PATH_BYTES,
};
use crate::errors::{LumaError, Result};
use crate::terminal::home_dir;

pub async fn local_list(path: Option<String>) -> Result<DirectoryListing> {
    tokio::task::spawn_blocking(move || list_blocking(path.as_deref()))
        .await
        .map_err(|error| LumaError::SftpFailed(format!("local directory task failed: {error}")))?
}

pub async fn local_mkdir(path: String, app_data_dir: PathBuf) -> Result<()> {
    tokio::task::spawn_blocking(move || {
        let path = validated_creation_path(&path)?;
        reject_app_data_path(&path, &app_data_dir)?;
        fs::create_dir(&path)
            .map_err(|error| creation_error("could not create local directory", error))
    })
    .await
    .map_err(|error| LumaError::SftpFailed(format!("local directory task failed: {error}")))?
}

pub async fn local_rename(from: String, to: String, app_data_dir: PathBuf) -> Result<()> {
    tokio::task::spawn_blocking(move || {
        let from = validated_existing_path(&from)?;
        let to = validated_creation_path(&to)?;
        reject_filesystem_root(&from)?;
        reject_app_data_path(&from, &app_data_dir)?;
        reject_app_data_path(&to, &app_data_dir)?;
        rename_new(&from, &to).map_err(|error| creation_error("could not rename local path", error))
    })
    .await
    .map_err(|error| LumaError::SftpFailed(format!("local rename task failed: {error}")))?
}

fn creation_error(context: &str, error: io::Error) -> LumaError {
    if error.kind() == io::ErrorKind::AlreadyExists {
        LumaError::SftpFailed("local destination already exists".into())
    } else {
        local_io_error(context, error)
    }
}

// Let the filesystem check for conflicts as part of the rename. This also
// protects dangling symlinks, which Path::exists follows and fails to see.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn rename_new(from: &Path, to: &Path) -> io::Result<()> {
    use rustix::fs::{renameat_with, RenameFlags, CWD};
    renameat_with(CWD, from, CWD, to, RenameFlags::NOREPLACE)?;
    Ok(())
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn rename_new(from: &Path, to: &Path) -> io::Result<()> {
    // On platforms without a no-replace primitive here, check the directory
    // entry itself. Another writer can still create it after this check.
    match fs::symlink_metadata(to) {
        Ok(_) => Err(io::ErrorKind::AlreadyExists.into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => fs::rename(from, to),
        Err(error) => Err(error),
    }
}

pub async fn local_delete(path: String, recursive: bool, app_data_dir: PathBuf) -> Result<()> {
    tokio::task::spawn_blocking(move || {
        let path = validated_existing_path(&path)?;
        reject_filesystem_root(&path)?;
        reject_app_data_path(&path, &app_data_dir)?;
        let metadata = fs::symlink_metadata(&path)
            .map_err(|error| local_io_error("could not inspect local path", error))?;
        if !metadata.file_type().is_dir() {
            return fs::remove_file(&path)
                .map_err(|error| local_io_error("could not delete local file", error));
        }
        if !recursive {
            return fs::remove_dir(&path)
                .map_err(|error| local_io_error("could not delete local directory", error));
        }

        let plan = build_local_delete_plan(path)?;
        for operation in plan {
            match operation {
                LocalDeleteOperation::File(path) => fs::remove_file(path)
                    .map_err(|error| local_io_error("could not delete local file", error))?,
                LocalDeleteOperation::Directory(path) => fs::remove_dir(path)
                    .map_err(|error| local_io_error("could not delete local directory", error))?,
            }
        }
        Ok(())
    })
    .await
    .map_err(|error| LumaError::SftpFailed(format!("local delete task failed: {error}")))?
}

fn list_blocking(path: Option<&str>) -> Result<DirectoryListing> {
    let requested = match path {
        None | Some("") => home_dir().ok_or_else(|| {
            LumaError::SftpFailed("the current user's home directory is unavailable".into())
        })?,
        Some(path) => validate_local_path(path)?,
    };
    let canonical = requested
        .canonicalize()
        .map_err(|error| local_io_error("could not resolve local directory", error))?;
    if !canonical.is_dir() {
        return Err(LumaError::InvalidInput(
            "local path must identify a directory".into(),
        ));
    }
    let canonical_text = path_to_string(&canonical)?;
    let mut entries = Vec::new();
    let read_dir = fs::read_dir(&canonical)
        .map_err(|error| local_io_error("could not read local directory", error))?;
    for entry in read_dir {
        if entries.len() >= MAX_DIRECTORY_ENTRIES {
            return Err(LumaError::SftpFailed(format!(
                "directory contains more than {MAX_DIRECTORY_ENTRIES} entries"
            )));
        }
        let entry = entry.map_err(|error| local_io_error("could not read local entry", error))?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| LumaError::SftpFailed("local filename is not valid Unicode".into()))?;
        if name.contains('\0') {
            return Err(LumaError::SftpFailed("local filename contains NUL".into()));
        }
        let metadata = fs::symlink_metadata(entry.path())
            .map_err(|error| local_io_error("could not inspect local entry", error))?;
        entries.push(local_entry(name, entry.path(), &metadata)?);
    }
    sort_entries(&mut entries);
    Ok(DirectoryListing {
        path: canonical_text,
        entries,
    })
}

pub(super) fn modified_seconds(metadata: &fs::Metadata) -> Option<i64> {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .and_then(|duration| i64::try_from(duration.as_secs()).ok())
}

fn local_entry(name: String, path: PathBuf, metadata: &fs::Metadata) -> Result<FileEntry> {
    let file_type = metadata.file_type();
    let kind = if file_type.is_dir() {
        "dir"
    } else if file_type.is_file() {
        "file"
    } else if file_type.is_symlink() {
        "symlink"
    } else {
        "other"
    };
    let size = file_type.is_file().then_some(metadata.len());
    let modified_at = modified_seconds(metadata);
    Ok(FileEntry {
        name,
        path: path_to_string(&path)?,
        kind: kind.into(),
        size,
        modified_at,
        permissions: local_permissions(metadata),
    })
}

#[cfg(unix)]
fn local_permissions(metadata: &fs::Metadata) -> Option<String> {
    use std::os::unix::fs::PermissionsExt;
    Some(format_permissions(metadata.permissions().mode()))
}

#[cfg(windows)]
fn local_permissions(metadata: &fs::Metadata) -> Option<String> {
    let mode = if metadata.permissions().readonly() {
        0o555
    } else {
        0o777
    };
    Some(format_permissions(mode))
}

fn format_permissions(mode: u32) -> String {
    let flags = [
        0o400, 0o200, 0o100, 0o040, 0o020, 0o010, 0o004, 0o002, 0o001,
    ];
    let symbols = ['r', 'w', 'x', 'r', 'w', 'x', 'r', 'w', 'x'];
    flags
        .into_iter()
        .zip(symbols)
        .map(|(flag, symbol)| if mode & flag != 0 { symbol } else { '-' })
        .collect()
}

pub(super) fn validate_local_path(path: &str) -> Result<PathBuf> {
    if path.is_empty() {
        return Err(LumaError::InvalidInput("local path is empty".into()));
    }
    if path.contains('\0') {
        return Err(LumaError::InvalidInput(
            "local path may not contain NUL".into(),
        ));
    }
    if path.len() > MAX_PATH_BYTES {
        return Err(LumaError::InvalidInput(format!(
            "local path exceeds {MAX_PATH_BYTES} bytes"
        )));
    }
    if has_empty_component(path) {
        return Err(LumaError::InvalidInput(
            "local path contains an empty component".into(),
        ));
    }
    let path = PathBuf::from(path);
    if !path.is_absolute() {
        return Err(LumaError::InvalidInput(
            "local path must be absolute".into(),
        ));
    }
    normalize_absolute(&path)
}

fn validated_existing_path(path: &str) -> Result<PathBuf> {
    let path = validate_local_path(path)?;
    fs::symlink_metadata(&path)
        .map_err(|error| local_io_error("local path does not exist", error))?;
    Ok(path)
}

pub(super) fn validated_creation_path(path: &str) -> Result<PathBuf> {
    let path = validate_local_path(path)?;
    let parent = path
        .parent()
        .ok_or_else(|| LumaError::InvalidInput("local path has no parent directory".into()))?;
    let name = path
        .file_name()
        .ok_or_else(|| LumaError::InvalidInput("local path has no final component".into()))?;
    let parent = parent
        .canonicalize()
        .map_err(|error| local_io_error("local parent directory does not exist", error))?;
    if !parent.is_dir() {
        return Err(LumaError::InvalidInput(
            "local parent path must be a directory".into(),
        ));
    }
    Ok(parent.join(name))
}

fn normalize_absolute(path: &Path) -> Result<PathBuf> {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
            Component::RootDir => normalized.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !normalized.pop() {
                    return Err(LumaError::InvalidInput(
                        "local path escapes its filesystem root".into(),
                    ));
                }
            }
            Component::Normal(part) => normalized.push(part),
        }
    }
    if !normalized.is_absolute() {
        return Err(LumaError::InvalidInput(
            "local path must be absolute".into(),
        ));
    }
    Ok(normalized)
}

#[cfg(windows)]
fn has_empty_component(path: &str) -> bool {
    let normalized = path.replace('\\', "/");
    let remainder = if let Some(remainder) = normalized.strip_prefix("//") {
        remainder
    } else if let Some(remainder) = normalized.strip_prefix('/') {
        remainder
    } else {
        normalized.as_str()
    };
    remainder.contains("//")
}

#[cfg(not(windows))]
fn has_empty_component(path: &str) -> bool {
    path.strip_prefix('/').unwrap_or(path).contains("//") || path.starts_with("//")
}

pub(super) fn reject_app_data_path(path: &Path, app_data_dir: &Path) -> Result<()> {
    // Rename and delete operate on the last directory entry, even when it
    // points elsewhere. Check the entry itself as well as any existing target.
    let app = app_data_dir
        .canonicalize()
        .map_err(|error| local_io_error("could not locate application data", error))?;
    let entry = match (path.parent(), path.file_name()) {
        (Some(parent), Some(name)) => parent
            .canonicalize()
            .map_err(|error| local_io_error("could not resolve local parent", error))?
            .join(name),
        _ => path.to_path_buf(),
    };
    if path_is_within(&entry, &app)
        || path_is_within(&app, &entry)
        || path_is_within(app_data_dir, path)
        || entry
            .canonicalize()
            .is_ok_and(|target| path_is_within(&target, &app))
    {
        return Err(LumaError::InvalidInput(
            "local operation may not modify Luma's application data directory".into(),
        ));
    }
    Ok(())
}

#[cfg(windows)]
fn path_is_within(path: &Path, parent: &Path) -> bool {
    let path_components = path
        .components()
        .map(|component| component.as_os_str().to_string_lossy().to_lowercase())
        .collect::<Vec<_>>();
    let parent_components = parent
        .components()
        .map(|component| component.as_os_str().to_string_lossy().to_lowercase())
        .collect::<Vec<_>>();
    path_components.starts_with(&parent_components)
}

#[cfg(not(windows))]
fn path_is_within(path: &Path, parent: &Path) -> bool {
    path.starts_with(parent)
}

fn reject_filesystem_root(path: &Path) -> Result<()> {
    if path.parent().is_none() {
        return Err(LumaError::InvalidInput(
            "filesystem roots may not be renamed or deleted".into(),
        ));
    }
    Ok(())
}

fn path_to_string(path: &Path) -> Result<String> {
    path.to_str()
        .map(str::to_string)
        .ok_or_else(|| LumaError::SftpFailed("local path is not valid Unicode".into()))
}

fn local_io_error(context: &str, error: std::io::Error) -> LumaError {
    LumaError::SftpFailed(format!("{context}: {error}"))
}

enum LocalDeleteOperation {
    File(PathBuf),
    Directory(PathBuf),
}

enum PendingLocalDelete {
    Visit { path: PathBuf, depth: usize },
    RemoveDirectory(PathBuf),
}

fn build_local_delete_plan(root: PathBuf) -> Result<Vec<LocalDeleteOperation>> {
    let mut stack = vec![PendingLocalDelete::Visit {
        path: root,
        depth: 0,
    }];
    let mut budget = DeleteBudget::new(MAX_DELETE_DEPTH, MAX_DELETE_ENTRIES);
    budget.visit(0)?;
    let mut plan = Vec::new();

    while let Some(pending) = stack.pop() {
        match pending {
            PendingLocalDelete::RemoveDirectory(path) => {
                plan.push(LocalDeleteOperation::Directory(path));
            }
            PendingLocalDelete::Visit { path, depth } => {
                let metadata = fs::symlink_metadata(&path)
                    .map_err(|error| local_io_error("could not inspect local path", error))?;
                if !metadata.file_type().is_dir() {
                    plan.push(LocalDeleteOperation::File(path));
                    continue;
                }
                let mut children = Vec::new();
                for child in fs::read_dir(&path)
                    .map_err(|error| local_io_error("could not read local directory", error))?
                {
                    budget.visit(depth + 1)?;
                    children.push(
                        child
                            .map_err(|error| local_io_error("could not read local entry", error))?
                            .path(),
                    );
                }
                stack.push(PendingLocalDelete::RemoveDirectory(path));
                for child in children.into_iter().rev() {
                    stack.push(PendingLocalDelete::Visit {
                        path: child,
                        depth: depth + 1,
                    });
                }
            }
        }
    }
    Ok(plan)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_paths_must_be_absolute_bounded_and_nul_free() {
        assert_eq!(
            validate_local_path("relative/path").unwrap_err().category(),
            "invalid-input"
        );
        assert_eq!(
            validate_local_path("bad\0path").unwrap_err().category(),
            "invalid-input"
        );
        let long = if cfg!(windows) {
            format!("C:\\{}", "a".repeat(MAX_PATH_BYTES))
        } else {
            format!("/{}", "a".repeat(MAX_PATH_BYTES))
        };
        assert_eq!(
            validate_local_path(&long).unwrap_err().category(),
            "invalid-input"
        );
    }

    #[test]
    fn local_paths_normalize_dot_and_parent_components() {
        let input = if cfg!(windows) {
            r"C:\Users\.\alice\docs\..\file.txt"
        } else {
            "/home/./alice/docs/../file.txt"
        };
        let normalized = validate_local_path(input).unwrap();
        let text = normalized.to_string_lossy();
        assert!(!text.contains("/./"));
        assert!(!text.contains("\\.\\"));
        assert!(!text.contains("docs/.."));
        assert!(!text.contains("docs\\.."));
    }

    #[test]
    fn local_paths_reject_empty_components() {
        let input = if cfg!(windows) {
            r"C:\Users\\alice"
        } else {
            "/home//alice"
        };
        assert_eq!(
            validate_local_path(input).unwrap_err().category(),
            "invalid-input"
        );
    }

    #[test]
    fn permission_format_is_nine_rwx_characters() {
        assert_eq!(format_permissions(0o755), "rwxr-xr-x");
        assert_eq!(format_permissions(0o600), "rw-------");
    }

    #[test]
    fn refuses_to_modify_app_data_descendants() {
        let base = std::env::temp_dir().join(format!("luma-sftp-test-{}", uuid::Uuid::new_v4()));
        let app_data = base.join("app-data");
        fs::create_dir_all(&app_data).unwrap();
        let protected = app_data.join("luma.db");
        fs::write(&protected, b"db").unwrap();
        let error = reject_app_data_path(&protected, &app_data).unwrap_err();
        assert_eq!(error.category(), "invalid-input");
        fs::remove_dir_all(base).unwrap();
    }

    fn path_text(path: &Path) -> String {
        path.to_str().unwrap().to_owned()
    }

    #[tokio::test]
    async fn cannot_rename_a_parent_of_app_data() {
        check_parent_protected(true).await;
    }

    #[tokio::test]
    async fn cannot_recursively_delete_a_parent_of_app_data() {
        check_parent_protected(false).await;
    }

    async fn check_parent_protected(rename: bool) {
        let temp = tempfile::tempdir().unwrap();
        let parent = temp.path().join("settings");
        let app = parent.join("luma");
        let database = app.join("database");
        fs::create_dir_all(&app).unwrap();
        fs::write(&database, b"keep").unwrap();

        let result = if rename {
            let target = temp.path().join("other");
            local_rename(path_text(&parent), path_text(&target), app).await
        } else {
            local_delete(path_text(&parent), true, app).await
        };
        assert_eq!(result.unwrap_err().category(), "invalid-input");
        assert_eq!(fs::read(database).unwrap(), b"keep");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn rename_preserves_a_dangling_link_at_the_destination() {
        use std::os::unix::fs::symlink;
        let temp = tempfile::tempdir().unwrap();
        let app = temp.path().join("app");
        fs::create_dir(&app).unwrap();
        let from = temp.path().join("report");
        let to = temp.path().join("link");
        fs::write(&from, b"contents").unwrap();
        symlink("missing", &to).unwrap();

        let result = local_rename(path_text(&from), path_text(&to), app).await;
        assert!(result.unwrap_err().to_string().contains("already exists"));
        assert_eq!(fs::read_link(to).unwrap(), Path::new("missing"));
        assert_eq!(fs::read(from).unwrap(), b"contents");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_link_stored_in_app_data_is_protected_even_when_its_target_is_outside() {
        use std::os::unix::fs::symlink;
        let temp = tempfile::tempdir().unwrap();
        let app = temp.path().join("app");
        fs::create_dir(&app).unwrap();
        let target = temp.path().join("external");
        fs::write(&target, b"external file").unwrap();
        let link = app.join("link");
        symlink(&target, &link).unwrap();

        let result = local_delete(path_text(&link), false, app).await;
        assert_eq!(result.unwrap_err().category(), "invalid-input");
        assert_eq!(fs::read_link(link).unwrap(), target);
    }

    #[tokio::test]
    async fn moving_a_sibling_with_a_similar_name_does_not_affect_app_data() {
        let temp = tempfile::tempdir().unwrap();
        let app = temp.path().join("luma");
        let folder = temp.path().join("luma-files");
        let target = temp.path().join("working files");
        fs::create_dir(&app).unwrap();
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("📁.txt"), b"contents").unwrap();
        local_rename(path_text(&folder), path_text(&target), app.clone())
            .await
            .unwrap();
        assert_eq!(fs::read(target.join("📁.txt")).unwrap(), b"contents");
        assert!(local_delete(path_text(&target), false, app.clone())
            .await
            .is_err());
        local_delete(path_text(&target), true, app.clone())
            .await
            .unwrap();
        assert!(!target.exists());
        assert!(app.is_dir());
    }
    #[tokio::test]
    async fn creating_a_folder_checks_the_same_app_data_boundary() {
        let temp = tempfile::tempdir().unwrap();
        let app = temp.path().join("app");
        fs::create_dir(&app).unwrap();
        let protected = app.join("new folder");
        let result = local_mkdir(path_text(&protected), app.clone()).await;
        assert_eq!(result.unwrap_err().category(), "invalid-input");
        assert!(!protected.exists());

        let child = temp.path().join("new folder");
        local_mkdir(path_text(&child), app.clone()).await.unwrap();
        assert!(child.is_dir());
        let result = local_mkdir(path_text(&child), app).await;
        assert!(result.unwrap_err().to_string().contains("already exists"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn directory_aliases_cannot_redirect_a_creation_into_app_data() {
        let temp = tempfile::tempdir().unwrap();
        let app = temp.path().join("app");
        let alias = temp.path().join("alias");
        fs::create_dir(&app).unwrap();
        std::os::unix::fs::symlink(&app, &alias).unwrap();
        let result = local_mkdir(path_text(&alias.join("new")), app.clone()).await;
        assert_eq!(result.unwrap_err().category(), "invalid-input");
        assert!(!app.join("new").exists());
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn only_one_concurrent_rename_can_claim_a_filename() {
        let temp = tempfile::tempdir().unwrap();
        let to = temp.path().join("shared");
        let start = std::sync::Barrier::new(8);
        let sources: Vec<_> = (0..8)
            .map(|n| {
                let path = temp.path().join(format!("source-{n}"));
                fs::write(&path, [n]).unwrap();
                path
            })
            .collect();
        std::thread::scope(|scope| {
            for from in &sources {
                scope.spawn(|| {
                    start.wait();
                    if let Err(error) = rename_new(from, &to) {
                        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
                    }
                });
            }
        });
        let winner = fs::read(&to).unwrap()[0] as usize;
        assert!(winner < sources.len());
        for (n, from) in sources.iter().enumerate() {
            if n == winner {
                assert!(!from.exists());
            } else {
                assert_eq!(fs::read(from).unwrap(), [n as u8]);
            }
        }
    }
}
