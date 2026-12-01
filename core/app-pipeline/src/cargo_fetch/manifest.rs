use std::path::{Path, PathBuf};

use toml::{Table, Value};

use super::{LOCK, MANIFEST, PATH_LIMIT};

const GROUPS: [&str; 5] = [
    "dependencies",
    "dev-dependencies",
    "dev_dependencies",
    "build-dependencies",
    "build_dependencies",
];

type PolicyResult<T = ()> = Result<T, &'static str>;

pub(super) fn validate(
    manifest: &Table,
    directory: &Path,
    has_manifest: impl Fn(&Path) -> bool,
    mut add_stub: impl FnMut(PathBuf) -> PolicyResult,
) -> PolicyResult {
    if manifest.contains_key("patch") || manifest.contains_key("replace") {
        return Err("dependency overrides are not supported");
    }
    for group in GROUPS {
        dependencies(manifest, group, directory, &has_manifest)?;
    }
    if let Some(targets) = table(manifest, "target")? {
        for target in targets.values() {
            let target = target
                .as_table()
                .ok_or("expected a Cargo dependency target table")?;
            for group in GROUPS {
                dependencies(target, group, directory, &has_manifest)?;
            }
        }
    }
    if let Some(workspace) = table(manifest, "workspace")? {
        dependencies(workspace, "dependencies", directory, &has_manifest)?;
        for name in ["members", "default-members", "exclude"] {
            if let Some(paths) = workspace.get(name) {
                for path in paths
                    .as_array()
                    .ok_or("expected a Cargo workspace path list")?
                {
                    if path.as_str().is_some_and(unsafe_workspace_glob) {
                        return Err("workspace globs cannot contain parent components");
                    }
                    workspace_path(directory, path)?;
                }
            }
        }
    }

    for name in ["package", "project"] {
        if let Some(package) = table(manifest, name)? {
            if let Some(workspace) = package.get("workspace") {
                local_manifest(directory, workspace, &has_manifest)?;
            }
            if let Some(build) = package.get("build").filter(|build| !build.is_bool()) {
                add_stub(source_path(directory, build)?)?;
            }
        }
    }
    if let Some(path) = table(manifest, "lib")?.and_then(|lib| lib.get("path")) {
        add_stub(source_path(directory, path)?)?;
    }
    for target in ["bin", "example", "test", "bench"] {
        if let Some(entries) = manifest.get(target) {
            for entry in entries.as_array().ok_or("expected Cargo target entries")? {
                let entry = entry.as_table().ok_or("expected a Cargo target entry")?;
                if let Some(path) = entry.get("path") {
                    add_stub(source_path(directory, path)?)?;
                }
            }
        }
    }
    Ok(())
}

fn unsafe_workspace_glob(path: &str) -> bool {
    const META: [char; 3] = ['*', '?', '['];
    path.contains(META)
        && path.split('/').any(|component| {
            let prefix = component.split(META).next().unwrap_or_default();
            // Cargo's glob matcher considers special directory entries when a pattern
            // starts with a literal dot. Require a distinguishing literal prefix.
            component == ".." || (prefix != component && matches!(prefix, "." | ".."))
        })
}
fn table<'a>(input: &'a Table, key: &str) -> PolicyResult<Option<&'a Table>> {
    input
        .get(key)
        .map(|value| value.as_table().ok_or("expected a Cargo table"))
        .transpose()
}

fn dependencies(
    owner: &Table,
    group: &str,
    directory: &Path,
    has_manifest: &impl Fn(&Path) -> bool,
) -> PolicyResult {
    for entry in table(owner, group)?.into_iter().flat_map(Table::values) {
        if entry.is_str() {
            continue;
        }
        let fields = entry
            .as_table()
            .ok_or("expected a Cargo dependency specification")?;
        if fields.iter().any(|(key, value)| {
            if key == "registry" {
                return value.as_str() != Some("crates-io");
            }
            !matches!(
                key.as_str(),
                "version"
                    | "path"
                    | "workspace"
                    | "package"
                    | "features"
                    | "optional"
                    | "default-features"
                    | "default_features"
                    | "public"
                    | "artifact"
                    | "lib"
                    | "target"
            )
        }) {
            return Err("dependencies must use crates.io or an in-workspace path");
        }
        if let Some(path) = fields.get("path") {
            local_manifest(directory, path, has_manifest)?;
        }
    }
    Ok(())
}

fn local_manifest(
    directory: &Path,
    value: &Value,
    has_manifest: &impl Fn(&Path) -> bool,
) -> PolicyResult {
    if !has_manifest(&workspace_path(directory, value)?.join(MANIFEST)) {
        return Err("local path requires a Cargo.toml inside the workspace");
    }
    Ok(())
}

fn source_path(directory: &Path, value: &Value) -> PolicyResult<PathBuf> {
    let path = workspace_path(directory, value)?;
    let Some(name) = path.file_name() else {
        return Err("expected a workspace source file path");
    };
    if name == MANIFEST || name == LOCK {
        return Err("Cargo target path must name a source file");
    }
    Ok(path)
}

fn workspace_path(directory: &Path, value: &Value) -> PolicyResult<PathBuf> {
    let error = "Cargo paths must stay inside the workspace";
    let value = value
        .as_str()
        .filter(|value| {
            !value.is_empty()
                && value.len() <= PATH_LIMIT
                && !value.starts_with('/')
                && !value.contains(['\\', ':', '\0'])
        })
        .ok_or(error)?;
    let mut result = directory.to_owned();
    for part in value.split('/') {
        match part {
            "" | "." => {}
            ".." if result.pop() => {}
            ".." | ".cargo" => return Err(error),
            part => result.push(part),
        }
    }
    if result.as_os_str().len() > PATH_LIMIT {
        return Err(error);
    }
    Ok(result)
}
