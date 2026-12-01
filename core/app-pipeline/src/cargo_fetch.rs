mod manifest;

use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{self, Cursor, Read},
    path::{Path, PathBuf},
};

use rentnerproxy_artifacts::{digest, invalid, read_file};
use serde::Deserialize;
use tar::{Archive, Entry};
use toml::{Table, Value};

const ARCHIVE_LIMIT: u64 = 64 * 1024 * 1024;
const FILE_LIMIT: usize = 10_000;
const MAX_STUBS: usize = 10_000;
const PATH_LIMIT: usize = 1024;
const MANIFEST: &str = "Cargo.toml";
const LOCK: &str = "Cargo.lock";
const CRATES_IO: &str = "registry+https://github.com/rust-lang/crates.io-index";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Request {
    archive_path: PathBuf,
    output_directory: PathBuf,
    lock_sha256: String,
}

#[derive(Default)]
struct Inputs {
    manifests: BTreeMap<PathBuf, Vec<u8>>,
    directories: BTreeSet<PathBuf>,
    files: BTreeSet<PathBuf>,
    lock: Option<Vec<u8>>,
}

pub(super) fn stage(request: Request) -> io::Result<()> {
    let bytes = read_file(&request.archive_path, ARCHIVE_LIMIT)?;
    let inputs = Inputs::from_archive(&bytes)?;
    let lock = inputs
        .lock
        .as_deref()
        .ok_or_else(|| invalid("Candidate archive is missing core/Cargo.lock"))?;
    if digest(lock) != request.lock_sha256 {
        return Err(invalid(
            "Candidate Cargo.lock differs from the admitted lock",
        ));
    }
    validate_lock(lock)?;
    let stubs = inputs.validate_manifests()?;
    inputs.materialize(&request.output_directory, &stubs, lock)
}

fn archive_path(bytes: &[u8]) -> io::Result<Option<PathBuf>> {
    let bytes = bytes.strip_prefix(b"./").unwrap_or(bytes);
    if bytes == b"core" || bytes == b"core/" {
        return Ok(Some(PathBuf::new()));
    }
    let Some(relative) = bytes.strip_prefix(b"core/") else {
        return Ok(None);
    };
    let relative = std::str::from_utf8(relative)
        .map_err(|_| invalid("Candidate Cargo paths must be UTF-8"))?
        .trim_end_matches('/');
    if relative.len() > PATH_LIMIT {
        return Err(invalid("Candidate Cargo path exceeds its byte limit"));
    }
    let mut path = PathBuf::new();
    for part in relative.split('/') {
        if part == ".cargo" {
            return Ok(None);
        }
        if part.is_empty() || matches!(part, "." | "..") || part.contains(['\\', ':', '\0']) {
            return Err(invalid("Invalid path in candidate Cargo workspace"));
        }
        path.push(part);
    }
    Ok(Some(path))
}

fn bounded_entry(entry: &mut Entry<'_, Cursor<&[u8]>>, max_bytes: u64) -> io::Result<Vec<u8>> {
    if entry.size() > max_bytes {
        return Err(invalid("Candidate Cargo input exceeds its byte limit"));
    }
    let mut bytes = Vec::new();
    entry.read_to_end(&mut bytes)?;
    Ok(bytes)
}

fn parse_toml(bytes: &[u8]) -> Option<Table> {
    std::str::from_utf8(bytes).ok()?.parse().ok()
}

fn add_stub(stubs: &mut BTreeSet<PathBuf>, path: PathBuf) -> Result<(), &'static str> {
    if stubs.len() >= MAX_STUBS && !stubs.contains(&path) {
        return Err("candidate Cargo workspace has too many source stubs");
    }
    stubs.insert(path);
    Ok(())
}

fn validate_lock(bytes: &[u8]) -> io::Result<()> {
    // The published dependency admission verifies structure and checksums. Restrict its
    // accepted external sources here until Marketplace adopts the updated SDK.
    let valid = parse_toml(bytes).is_some_and(|lock| {
        lock.get("package")
            .and_then(Value::as_array)
            .is_some_and(|packages| {
                packages.iter().all(|package| {
                    package.as_table().is_some_and(|entry| {
                        entry
                            .get("source")
                            .is_none_or(|source| source.as_str() == Some(CRATES_IO))
                    })
                })
            })
    });
    if !valid {
        return Err(invalid(
            "Candidate Cargo.lock must use crates.io for external packages",
        ));
    }
    Ok(())
}

impl Inputs {
    fn from_archive(bytes: &[u8]) -> io::Result<Self> {
        let mut archive = Archive::new(Cursor::new(bytes));
        let mut inputs = Self::default();
        for (index, entry) in archive.entries_with_seek()?.enumerate() {
            if index >= FILE_LIMIT {
                return Err(invalid("Candidate source archive has too many entries"));
            }
            let mut entry = entry?;
            let Some(path) = archive_path(&entry.path_bytes())? else {
                continue;
            };
            let kind = entry.header().entry_type();
            if kind.is_dir() {
                inputs.add_directories(path.ancestors())?;
                continue;
            }
            if !kind.is_file() || path.as_os_str().is_empty() {
                return Err(invalid(
                    "Candidate Cargo workspace requires regular files and directories",
                ));
            }
            if !inputs.files.insert(path.clone()) {
                return Err(invalid(
                    "Candidate Cargo workspace contains a duplicate path",
                ));
            }
            if let Some(parent) = path.parent() {
                inputs.add_directories(parent.ancestors())?;
            }
            if path == Path::new(LOCK) {
                inputs.lock = Some(bounded_entry(&mut entry, 4 * 1024 * 1024)?);
            } else if path.file_name().is_some_and(|name| name == MANIFEST) {
                let bytes = bounded_entry(&mut entry, 1024 * 1024)?;
                inputs.manifests.insert(path, bytes);
            }
        }
        if !inputs.directories.is_disjoint(&inputs.files) {
            return Err(invalid("Candidate Cargo workspace paths overlap"));
        }
        Ok(inputs)
    }

    fn add_directories<'a>(&mut self, paths: impl IntoIterator<Item = &'a Path>) -> io::Result<()> {
        for path in paths {
            self.directories.insert(path.to_owned());
            if self.directories.len() > FILE_LIMIT + 1 {
                return Err(invalid(
                    "Candidate Cargo workspace has too many directories",
                ));
            }
        }
        Ok(())
    }

    fn validate_manifests(&self) -> io::Result<BTreeSet<PathBuf>> {
        if !self.manifests.contains_key(Path::new(MANIFEST)) {
            return Err(invalid("Candidate archive is missing core/Cargo.toml"));
        }
        let mut stubs = BTreeSet::new();
        for path in self
            .files
            .iter()
            .filter(|path| path.extension().is_some_and(|extension| extension == "rs"))
        {
            add_stub(&mut stubs, path.clone()).map_err(invalid)?;
        }
        for (path, bytes) in &self.manifests {
            let error = |reason| {
                invalid(format!(
                    "Invalid candidate Cargo manifest {path:?}: {reason}"
                ))
            };
            let table = parse_toml(bytes).ok_or_else(|| error("expected UTF-8 TOML"))?;
            let directory = path.parent().expect("manifest path is workspace-relative");
            manifest::validate(
                &table,
                directory,
                |path| self.manifests.contains_key(path),
                |path| add_stub(&mut stubs, path),
            )
            .map_err(error)?;
            if table.contains_key("workspace")
                && let Some(readme) = ["README.md", "README.txt", "README"]
                    .into_iter()
                    .map(|name| directory.join(name))
                    .find(|path| self.files.contains(path))
            {
                add_stub(&mut stubs, readme).map_err(error)?;
            }
        }
        if !stubs.is_disjoint(&self.directories) {
            return Err(invalid("Invalid candidate Cargo target paths"));
        }
        let mut added_directories = BTreeSet::new();
        for path in &stubs {
            for parent in path.ancestors().skip(1) {
                if stubs.contains(parent) || self.files.contains(parent) {
                    return Err(invalid("Candidate Cargo target paths overlap"));
                }
                if self.directories.contains(parent) {
                    break;
                }
                added_directories.insert(parent);
                if self.directories.len() + added_directories.len() > FILE_LIMIT + 1 {
                    return Err(invalid(
                        "Candidate Cargo workspace has too many directories",
                    ));
                }
            }
        }
        Ok(stubs)
    }

    fn materialize(&self, output: &Path, stubs: &BTreeSet<PathBuf>, lock: &[u8]) -> io::Result<()> {
        fs::create_dir(output)?;
        let core = output.join("core");
        fs::create_dir(&core)?;
        for path in &self.directories {
            fs::create_dir_all(core.join(path))?;
        }
        for (path, bytes) in &self.manifests {
            write_input(&core.join(path), bytes)?;
        }
        write_input(&core.join(LOCK), lock)?;
        for path in stubs {
            let path = core.join(path);
            fs::create_dir_all(path.parent().expect("stub has a parent"))?;
            write_input(&path, b"")?;
        }
        Ok(())
    }
}

fn write_input(path: &Path, bytes: &[u8]) -> io::Result<()> {
    use std::io::Write;
    fs::File::create_new(path)?.write_all(bytes)
}
