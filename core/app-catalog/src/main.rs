mod candidate_zip;
mod ipc;
mod renewal;

use ipc::{
    CATALOG_LIMIT, Command, FILE_TOTAL_LIMIT, FilePath, FileReply, ICON_LIMIT, ICON_TOTAL_LIMIT,
    MAX_FILES, MAX_GENERATION, MAX_ICONS, MAX_REQUESTS, Pipe, ROOT_LIMIT, Reply, invalid_frame,
    logical_icon_path, static_file_limit,
};
use rentnerproxy_app_catalog::{
    CatalogError, ReadOptions, SigningKeys, TrustedCatalog, UpdateOptions, bootstrap_catalog,
    read_catalog, update_catalog,
};
use std::collections::BTreeMap;
use std::env;
use std::io::{self, BufRead, BufReader, BufWriter, Write};
use std::path::Path;
use std::process::ExitCode;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

struct Worker<R, W> {
    pipe: Pipe<R, W>,
    keys: Option<Keys>,
    trusted: Option<Checkpoint>,
}

enum Keys {
    Publication(Box<SigningKeys>),
    Renewal(Box<renewal::Keys>),
}

struct Checkpoint {
    generation: u64,
    catalog: TrustedCatalog,
    metadata: renewal::Metadata,
}

impl<R: BufRead, W: Write> Worker<R, W> {
    fn run(&mut self) -> io::Result<()> {
        while let Some(command) = self.pipe.command()? {
            match command {
                Command::Configure { publication } => self.configure(publication)?,
                Command::Read {
                    now,
                    allow_expired_roles,
                    next_root,
                } => self.read(now, allow_expired_roles, next_root)?,
                Command::Update {
                    generation,
                    now,
                    next_root,
                    icons,
                } => self.update(generation, now, next_root, icons)?,
                Command::Bootstrap { now } => self.bootstrap(now)?,
                Command::Renew { generation, now } => self.renew(generation, now)?,
                Command::Maintain {
                    generation,
                    now,
                    next_root,
                } => self.maintain(generation, now, next_root)?,
            }
            self.pipe.flush()?;
        }
        Ok(())
    }

    fn configure(&mut self, publication: bool) -> io::Result<()> {
        if self.keys.is_some() || self.trusted.is_some() {
            return Err(invalid_frame());
        }
        let snapshot = self.pipe.secret_bytes()?;
        let timestamp = self.pipe.secret_bytes()?;
        let targets = publication.then(|| self.pipe.secret_bytes()).transpose()?;
        let result = (|| {
            let snapshot = pem(&snapshot)?;
            let timestamp = pem(&timestamp)?;
            match targets {
                Some(targets) => SigningKeys::from_pem(pem(&targets)?, snapshot, timestamp)
                    .map(Box::new)
                    .map(Keys::Publication),
                None => renewal::Keys::from_pem(snapshot, timestamp)
                    .map(Box::new)
                    .map(Keys::Renewal),
            }
        })();
        match result {
            Ok(keys) => {
                self.keys = Some(keys);
                self.pipe.send_control(Reply::Ready)
            }
            Err(error) => self.send_error(&error),
        }
    }

    fn publication_keys(&self) -> Result<&SigningKeys, CatalogError> {
        match &self.keys {
            Some(Keys::Publication(keys)) => Ok(keys),
            _ => Err(CatalogError::new("Missing catalog signing keys")),
        }
    }

    fn checkpoint(&self, generation: u64) -> Result<&Checkpoint, CatalogError> {
        self.trusted
            .as_ref()
            .filter(|state| state.generation == generation)
            .ok_or_else(|| CatalogError::new("Stale trusted catalog generation"))
    }

    fn optional_root(&mut self, present: bool) -> io::Result<Option<Vec<u8>>> {
        present.then(|| self.pipe.bytes(ROOT_LIMIT)).transpose()
    }

    fn read(
        &mut self,
        now: Option<String>,
        allow_expired_roles: bool,
        next_root: bool,
    ) -> io::Result<()> {
        let pinned_root = self.pipe.bytes(ROOT_LIMIT)?;
        let next_root = self.optional_root(next_root)?;
        let now = match parse_now(now.as_deref()) {
            Ok(now) => now,
            Err(error) => return self.send_error(&error),
        };
        let mut requests = 0;
        let mut failure = None;
        let mut metadata = renewal::ReadMetadata::default();
        let result = read_catalog(
            |path, max_bytes| {
                requests += 1;
                let bytes = if failure.is_some() || requests > MAX_REQUESTS {
                    Err(invalid_frame())
                } else {
                    request_file(&mut self.pipe, path, max_bytes)
                };
                let bytes = bytes.unwrap_or_else(|error| {
                    failure.get_or_insert(error);
                    Err(CatalogError::new("Catalog file transport failed"))
                });
                if let Ok(Some(bytes)) = &bytes {
                    metadata.retain(path, bytes);
                }
                bytes
            },
            &pinned_root,
            ReadOptions {
                now,
                allow_expired_roles,
                next_root: next_root.as_deref(),
                previous: self.trusted.as_ref().map(|state| &state.catalog),
            },
        );
        if let Some(error) = failure {
            return Err(error);
        }
        let (catalog, metadata, targets_due) = match result.and_then(|catalog| {
            let metadata = metadata.verified()?;
            let targets_due = metadata.targets_due(now, next_root.as_deref())?;
            Ok((catalog, metadata, targets_due))
        }) {
            Ok(state) => state,
            Err(error) => return self.send_error(&error),
        };
        let generation = self
            .trusted
            .as_ref()
            .map_or(1, |previous| previous.generation + 1);
        if generation > MAX_GENERATION || catalog.catalog_bytes().len() > CATALOG_LIMIT {
            return Err(invalid_frame());
        }
        self.pipe.send_control(Reply::Catalog {
            generation,
            targets_due,
        })?;
        self.pipe.send_bytes(catalog.catalog_bytes())?;
        self.trusted = Some(Checkpoint {
            generation,
            catalog,
            metadata,
        });
        Ok(())
    }

    fn renew(&mut self, generation: u64, now: Option<String>) -> io::Result<()> {
        let result = (|| {
            let Some(Keys::Renewal(keys)) = &self.keys else {
                return Err(CatalogError::new("Missing catalog renewal keys"));
            };
            self.checkpoint(generation)?
                .metadata
                .renew(keys, parse_now(now.as_deref())?)
        })();
        self.send_result(result)
    }

    fn maintain(
        &mut self,
        generation: u64,
        now: Option<String>,
        next_root: bool,
    ) -> io::Result<()> {
        let next_root = self.optional_root(next_root)?;
        let result = (|| {
            let state = self.checkpoint(generation)?;
            let keys = self.publication_keys()?;
            let now = parse_now(now.as_deref())?;
            let next_root = next_root.as_deref();
            if !state.metadata.targets_due(now, next_root)? {
                return Ok(BTreeMap::new());
            }
            update_catalog(
                &state.catalog,
                state.catalog.catalog_bytes(),
                keys,
                UpdateOptions {
                    now,
                    next_root,
                    icons: &BTreeMap::new(),
                },
            )
        })();
        self.send_result(result)
    }

    fn update(
        &mut self,
        generation: u64,
        now: Option<String>,
        next_root: bool,
        count: usize,
    ) -> io::Result<()> {
        if count > MAX_ICONS {
            return Err(invalid_frame());
        }
        let catalog = self.pipe.bytes(CATALOG_LIMIT)?;
        let next_root = self.optional_root(next_root)?;
        let mut icons = BTreeMap::new();
        let mut icon_bytes_left = ICON_TOTAL_LIMIT;
        for _ in 0..count {
            let FilePath { path } = self.pipe.control::<FilePath<String>>()?;
            if !logical_icon_path(&path) || icons.contains_key(&path) {
                return Err(invalid_frame());
            }
            let bytes = self.pipe.bytes(ICON_LIMIT.min(icon_bytes_left))?;
            icon_bytes_left -= bytes.len();
            icons.insert(path, bytes);
        }
        let result = (|| {
            let state = &self.checkpoint(generation)?.catalog;
            let next = if catalog.is_empty() {
                state.catalog_bytes()
            } else {
                &catalog
            };
            update_catalog(
                state,
                next,
                self.publication_keys()?,
                UpdateOptions {
                    now: parse_now(now.as_deref())?,
                    next_root: next_root.as_deref(),
                    icons: &icons,
                },
            )
        })();
        self.send_result(result)
    }

    fn bootstrap(&mut self, now: Option<String>) -> io::Result<()> {
        let root = self.pipe.bytes(ROOT_LIMIT)?;
        let result =
            (|| bootstrap_catalog(&root, self.publication_keys()?, parse_now(now.as_deref())?))();
        self.send_result(result)
    }

    fn send_result(
        &mut self,
        result: Result<BTreeMap<String, Vec<u8>>, CatalogError>,
    ) -> io::Result<()> {
        let files = match result {
            Ok(files) => files,
            Err(error) => return self.send_error(&error),
        };
        if files.len() > MAX_FILES {
            return Err(invalid_frame());
        }
        let mut icon_count = 0;
        let mut icon_bytes = 0;
        let mut file_bytes_left = FILE_TOTAL_LIMIT;
        for (path, bytes) in &files {
            let max = static_file_limit(path)
                .ok_or_else(invalid_frame)?
                .min(file_bytes_left);
            if bytes.is_empty() || bytes.len() > max {
                return Err(invalid_frame());
            }
            file_bytes_left -= bytes.len();
            if path.starts_with("targets/assets/") {
                icon_count += 1;
                icon_bytes += bytes.len();
                if icon_count > MAX_ICONS || icon_bytes > ICON_TOTAL_LIMIT {
                    return Err(invalid_frame());
                }
            }
        }
        self.pipe
            .send_control(Reply::Files { count: files.len() })?;
        for (path, bytes) in files {
            self.pipe.send_control(FilePath { path })?;
            self.pipe.send_bytes(&bytes)?;
        }
        Ok(())
    }

    fn send_error(&mut self, error: &CatalogError) -> io::Result<()> {
        let message: String = error
            .to_string()
            .chars()
            .take(220)
            .map(|character| {
                if character.is_control() {
                    ' '
                } else {
                    character
                }
            })
            .collect();
        self.pipe.send_control(Reply::Error { message: &message })
    }
}

fn request_file(
    pipe: &mut Pipe<impl BufRead, impl Write>,
    path: &str,
    max_bytes: usize,
) -> io::Result<Result<Option<Vec<u8>>, CatalogError>> {
    let limit = static_file_limit(path).ok_or_else(invalid_frame)?;
    if max_bytes == 0 || max_bytes > limit {
        return Err(invalid_frame());
    }
    pipe.send_control(Reply::Request { path, max_bytes })?;
    pipe.flush()?;
    match pipe.control()? {
        FileReply::File { found } => Ok(Ok(found.then(|| pipe.bytes(max_bytes)).transpose()?)),
        FileReply::FileError => Ok(Err(CatalogError::new("Catalog file source failed"))),
    }
}

fn parse_now(value: Option<&str>) -> Result<OffsetDateTime, CatalogError> {
    match value {
        Some(value) => OffsetDateTime::parse(value, &Rfc3339)
            .map_err(|_| CatalogError::new("Invalid catalog time")),
        None => Ok(OffsetDateTime::now_utc()),
    }
}

fn pem(bytes: &[u8]) -> Result<&str, CatalogError> {
    std::str::from_utf8(bytes).map_err(|_| CatalogError::new("Invalid signing key encoding"))
}

fn main() -> ExitCode {
    let mut args = env::args_os().skip(1);
    let result = match args.next() {
        None => run_worker(),
        Some(command) if command == "extract-candidate" => {
            let (Some(archive), Some(destination), None) = (args.next(), args.next(), args.next())
            else {
                return ExitCode::FAILURE;
            };
            candidate_zip::extract(
                Path::new(&archive),
                Path::new(&destination),
                io::stdin().lock(),
            )
        }
        Some(_) => return ExitCode::FAILURE,
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => ExitCode::FAILURE,
    }
}

fn run_worker() -> io::Result<()> {
    let mut worker = Worker {
        pipe: Pipe::new(
            BufReader::new(io::stdin().lock()),
            BufWriter::new(io::stdout().lock()),
        ),
        keys: None,
        trusted: None,
    };
    worker.run()
}
