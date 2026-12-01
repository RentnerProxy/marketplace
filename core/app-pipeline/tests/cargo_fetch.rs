#![cfg(feature = "pipeline")]

use std::{
    fmt::Write,
    fs::{self, File},
    path::Path,
    process::{Command, Output, Stdio},
};

use rentnerproxy_artifacts::digest;
use serde_json::json;
use tar::{Builder, EntryType, Header};

const LOCK: &str = r#"
version = 4

[[package]]
name = "fixture-app"
version = "0.1.0"
dependencies = ["fixture-helper"]

[[package]]
name = "fixture-helper"
version = "0.1.0"
"#;

const ROOT: &str = r#"
[workspace]
members = ["crates/*"]
exclude = [".artifacts", ".example-*"]
resolver = "3"

[workspace.dependencies]
fixture-helper = { path = "crates/helper" }

[workspace.package]
edition = "2024"
"#;

const APP: &str = r#"
[package]
name = "fixture-app"
version = "0.1.0"
edition = "2024"
workspace = "../.."
build = "tools/prepare.codegen"
readme.workspace = true

[dependencies]
fixture-helper.workspace = true

[lib]
path = "custom/library"

[[bin]]
name = "fixture-app"
path = "commands/app.rs"
"#;

const HELPER: &str = r#"
[package]
name = "fixture-helper"
version = "0.1.0"
edition = "2024"
"#;

fn tar_entries(path: &Path, entries: &[(&str, &str, EntryType)]) {
    let mut tar = Builder::new(File::create(path).unwrap());
    for (name, body, kind) in entries {
        let mut header = Header::new_gnu();
        header.set_mode(0o644);
        header.set_entry_type(*kind);
        header.set_size(body.len() as u64);
        tar.append_data(&mut header, name, body.as_bytes()).unwrap();
    }
    tar.finish().unwrap();
}

fn invoke(archive: &Path, output: &Path, hash: &str) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_marketplace-app-pipeline"))
        .arg("stage-cargo-fetch")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    serde_json::to_writer(
        child.stdin.take().unwrap(),
        &json!({"archivePath":archive,"outputDirectory":output,"lockSha256":hash}),
    )
    .unwrap();
    child.wait_with_output().unwrap()
}

#[test]
fn stages_exact_manifests_and_empty_targets_for_locked_cargo_fetch() {
    let directory = tempfile::tempdir().unwrap();
    let archive = directory.path().join("source.tar");
    let output = directory.path().join("cargo-input");
    let entries = [
        ("core/Cargo.toml", ROOT),
        ("core/Cargo.lock", LOCK),
        ("core/README.md", "workspace documentation"),
        ("core/crates/app/Cargo.toml", APP),
        ("core/crates/helper/Cargo.toml", HELPER),
        ("core/crates/app/custom/library", "library source"),
        ("core/crates/app/commands/app.rs", "entrypoint source"),
        ("core/crates/app/tools/prepare.codegen", "build source"),
        ("core/crates/helper/src/lib.rs", "helper source"),
        ("core/crates/helper/src/bin/report/main.rs", "inferred bin"),
        ("core/crates/helper/build.rs", "inferred build script"),
        ("core/.cargo/config.toml", "# configuration"),
        ("core/crates/app/.cargo/config.toml", "# configuration"),
        ("core/crates/app/assets/example.txt", "fixture data"),
        ("core/crates/app/Cargo.lock", "nested metadata"),
        ("Cargo.toml", "# outside workspace"),
    ]
    .map(|(name, body)| (name, body, EntryType::Regular));
    tar_entries(&archive, &entries);
    let result = invoke(&archive, &output, &digest(LOCK.as_bytes()));
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    for (name, body) in [
        ("core/Cargo.toml", ROOT),
        ("core/Cargo.lock", LOCK),
        ("core/README.md", ""),
        ("core/crates/app/Cargo.toml", APP),
        ("core/crates/helper/Cargo.toml", HELPER),
        ("core/crates/app/custom/library", ""),
        ("core/crates/app/commands/app.rs", ""),
        ("core/crates/app/tools/prepare.codegen", ""),
        ("core/crates/helper/src/lib.rs", ""),
        ("core/crates/helper/src/bin/report/main.rs", ""),
        ("core/crates/helper/build.rs", ""),
    ] {
        assert_eq!(fs::read_to_string(output.join(name)).unwrap(), body);
    }
    for path in [
        "Cargo.toml",
        "core/.cargo",
        "core/crates/app/.cargo",
        "core/crates/app/assets/example.txt",
        "core/crates/app/Cargo.lock",
    ] {
        assert!(!output.join(path).exists(), "{path}");
    }

    let result = Command::new(env!("CARGO"))
        .current_dir(output.join("core"))
        .env("CARGO_HOME", directory.path().join("cargo-home"))
        .args(["fetch", "--offline", "--locked"])
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
}

#[test]
fn rejects_disallowed_workspace_manifest_sources_before_staging() {
    for (manifest, expected) in [
        (
            "[dependencies]\nexample = { registry = \"mirror\", version = \"1\" }",
            "must use crates.io",
        ),
        (
            "[target.'cfg(unix)'.dev_dependencies]\nexample = { git = \"https://example.invalid/tools\" }",
            "must use crates.io",
        ),
        (
            "[workspace.dependencies]\nexample = { registry = \"crates-io\", registry-index = \"https://example.invalid\", version = \"1\" }",
            "must use crates.io",
        ),
        (
            "[build-dependencies]\nexample = { path = \"../../../shared\" }",
            "must stay inside",
        ),
        (
            "[dependencies]\nexample = { path = \"../missing\" }",
            "requires a Cargo.toml",
        ),
        (
            "[patch.crates-io]\nexample = { version = \"1\" }",
            "overrides",
        ),
        (
            "[replace]\n\"example:1.0.0\" = { version = \"1\" }",
            "overrides",
        ),
    ] {
        let directory = tempfile::tempdir().unwrap();
        let archive = directory.path().join("source.tar");
        let output = directory.path().join("cargo-input");
        tar_entries(
            &archive,
            &[
                ("core/Cargo.toml", ROOT, EntryType::Regular),
                ("core/Cargo.lock", LOCK, EntryType::Regular),
                ("core/crates/helper/Cargo.toml", HELPER, EntryType::Regular),
                ("core/crates/app/Cargo.toml", manifest, EntryType::Regular),
            ],
        );
        let result = invoke(&archive, &output, &digest(LOCK.as_bytes()));
        assert!(!result.status.success());
        let error = String::from_utf8_lossy(&result.stderr);
        assert!(
            error.contains("Cargo manifest") && error.contains(expected),
            "{error}"
        );
        assert!(!output.exists());
    }
}

#[test]
fn admits_the_explicit_default_registry_and_checks_the_exact_lock() {
    let directory = tempfile::tempdir().unwrap();
    let archive = directory.path().join("source.tar");
    let output = directory.path().join("cargo-input");
    let manifest = format!(
        "{ROOT}\n[workspace.dependencies.example]\nregistry = \"crates-io\"\nversion = \"1\"\n"
    );
    let external = "\n[[package]]\nname = \"example\"\nversion = \"1.0.0\"\nsource = \"registry+https://github.com/rust-lang/crates.io-index\"\n";
    let lock = format!("{LOCK}{external}");
    let write = |lock| {
        tar_entries(
            &archive,
            &[
                ("core/Cargo.toml", &manifest, EntryType::Regular),
                ("core/Cargo.lock", lock, EntryType::Regular),
                ("core/crates/helper/Cargo.toml", HELPER, EntryType::Regular),
            ],
        )
    };

    write(&lock);
    let result = invoke(&archive, &output, &digest(LOCK.as_bytes()));
    assert!(!result.status.success());
    assert!(String::from_utf8_lossy(&result.stderr).contains("differs from the admitted lock"));
    assert!(!output.exists());

    let other_source = lock.replace(
        "registry+https://github.com/rust-lang/crates.io-index",
        "registry+https://example.invalid",
    );
    write(&other_source);
    let result = invoke(&archive, &output, &digest(other_source.as_bytes()));
    assert!(!result.status.success());
    assert!(
        String::from_utf8_lossy(&result.stderr)
            .contains("must use crates.io for external packages")
    );
    assert!(!output.exists());

    write(&lock);
    let result = invoke(&archive, &output, &digest(lock.as_bytes()));
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert_eq!(
        fs::read_to_string(output.join("core/Cargo.lock")).unwrap(),
        lock
    );
}

#[test]
fn fetch_inputs_require_regular_archive_entries_and_a_root_manifest() {
    let directory = tempfile::tempdir().unwrap();
    let archive = directory.path().join("source.tar");
    let output = directory.path().join("cargo-input");
    let lock = ("core/Cargo.lock", LOCK, EntryType::Regular);
    let helper = ("core/crates/helper/Cargo.toml", HELPER, EntryType::Regular);

    tar_entries(&archive, &[lock, helper]);
    let result = invoke(&archive, &output, &digest(LOCK.as_bytes()));
    assert!(!result.status.success());
    assert!(String::from_utf8_lossy(&result.stderr).contains("missing core/Cargo.toml"));

    let root = ("core/Cargo.toml", ROOT, EntryType::Regular);
    tar_entries(
        &archive,
        &[
            lock,
            helper,
            root,
            ("core/crates/helper/data.txt", "", EntryType::Symlink),
        ],
    );
    let result = invoke(&archive, &output, &digest(LOCK.as_bytes()));
    assert!(!result.status.success());
    assert!(
        String::from_utf8_lossy(&result.stderr).contains("requires regular files and directories")
    );
    assert!(!output.exists());
}

#[test]
fn rejects_workspace_selectors_that_do_not_stay_within_child_entries() {
    let directory = tempfile::tempdir().unwrap();
    let archive = directory.path().join("source.tar");
    let output = directory.path().join("cargo-input");
    for selector in ["crates/.*", "crates/.[.]", "crates/*/../member"] {
        let manifest = format!("[workspace]\nmembers = [{selector:?}]\n");
        tar_entries(
            &archive,
            &[
                ("core/Cargo.toml", &manifest, EntryType::Regular),
                ("core/Cargo.lock", LOCK, EntryType::Regular),
            ],
        );
        let result = invoke(&archive, &output, &digest(LOCK.as_bytes()));
        assert!(!result.status.success());
        assert!(
            String::from_utf8_lossy(&result.stderr)
                .contains("workspace globs cannot contain parent components")
        );
        assert!(!output.exists());
    }
}

#[test]
fn caps_distinct_source_stubs_during_manifest_validation() {
    let directory = tempfile::tempdir().unwrap();
    let archive = directory.path().join("source.tar");
    let output = directory.path().join("cargo-input");
    let mut manifest = String::new();
    for index in 0..10_001 {
        writeln!(manifest, "[[bin]]\npath = \"generated/{index}.rs\"").unwrap();
    }
    tar_entries(
        &archive,
        &[
            ("core/Cargo.toml", &manifest, EntryType::Regular),
            ("core/Cargo.lock", LOCK, EntryType::Regular),
        ],
    );
    let result = invoke(&archive, &output, &digest(LOCK.as_bytes()));
    assert!(!result.status.success());
    assert!(String::from_utf8_lossy(&result.stderr).contains("too many source stubs"));
    assert!(!output.exists());
}
