//! NAPI thin wrapper around `ream-mcp-core`. Story 33.2 exposes
//! the indexer + search + trace + audit_drift surface.
//!
//! Keep this layer DUMB: no business logic, just `#[napi]`-wrapped
//! re-exports of `ream-mcp-core` functions. Mirrors the
//! ream-events / ream-events-napi separation.

#![deny(clippy::unwrap_used, clippy::expect_used)]
#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used))]

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Task};
use napi_derive::napi;
use once_cell::sync::Lazy;

use ream_mcp_core::embeddings::{
    model_dir, model_url, MODEL_FILES, MODEL_NAME, MODEL_REPO, MODEL_REVISION,
};
use ream_mcp_core::indexer::{index, IndexConfig};
use ream_mcp_core::search::{search, SearchOptions, SearchResult};
use ream_mcp_core::store::{Store, StoredChunk};
use ream_mcp_core::trace::scan_dir;

/// Shared store cached by project-root path. Opening a SQLite DB +
/// bootstrapping the FTS5 schema is cheap, but we still want to
/// reuse one connection across NAPI calls so prepared statements
/// stay warm.
static STATE: Lazy<Mutex<Option<(PathBuf, Store)>>> = Lazy::new(|| Mutex::new(None));

fn db_path(root: &Path) -> PathBuf {
    root.join(".ream-mcp").join("index.sqlite")
}

fn with_store<R>(root: &str, f: impl FnOnce(&mut Store) -> R) -> Result<R, String> {
    let root_path = PathBuf::from(root);
    let mut guard = STATE.lock().map_err(|e| format!("state lock: {e}"))?;
    let needs_open = !matches!(guard.as_ref(), Some((p, _)) if p == &root_path);
    if needs_open {
        let store = Store::open(&db_path(&root_path)).map_err(|e| format!("store open: {e}"))?;
        *guard = Some((root_path.clone(), store));
    }
    let entry = guard
        .as_mut()
        .ok_or_else(|| "state mutated under us".to_string())?;
    Ok(f(&mut entry.1))
}

#[napi(js_name = "version")]
pub fn version() -> String {
    ream_mcp_core::version().to_string()
}

/// The pinned embeddings model, for `ream-mcp-reindex --download-model`.
/// Returns JSON `{ name, repo, revision, dir, files: [{ path, url, sha256,
/// bytes }] }`; `dir` is where the server loads the files from.
#[napi(js_name = "embeddingModel")]
pub fn embedding_model() -> napi::Result<String> {
    let files: Vec<_> = MODEL_FILES
        .iter()
        .map(|f| {
            serde_json::json!({
                "path": f.path,
                "url": model_url(f),
                "sha256": f.sha256,
                "bytes": f.bytes,
            })
        })
        .collect();
    let out = serde_json::json!({
        "name": MODEL_NAME,
        "repo": MODEL_REPO,
        "revision": MODEL_REVISION,
        "dir": model_dir().to_string_lossy(),
        "files": files,
    });
    serde_json::to_string(&out).map_err(|e| napi::Error::from_reason(format!("json: {e}")))
}

/// The corpus index, run on the libuv thread pool so the event loop keeps
/// serving requests (the MCP `initialize` included) while it works.
pub struct IndexTask {
    root: String,
    full: bool,
}

impl Task for IndexTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> napi::Result<String> {
        let result = with_store(&self.root, |store| {
            index(
                store,
                &IndexConfig {
                    root: PathBuf::from(&self.root),
                    full_rebuild: self.full,
                },
            )
        })
        .map_err(napi::Error::from_reason)?;
        let stats = result.map_err(|e| napi::Error::from_reason(format!("index: {e}")))?;
        serde_json::to_string(&stats).map_err(|e| napi::Error::from_reason(format!("json: {e}")))
    }

    fn resolve(&mut self, _env: Env, output: String) -> napi::Result<String> {
        Ok(output)
    }
}

/// Run an incremental (or full) corpus index off the main thread. Resolves
/// to the JSON-encoded `IndexStats` (`{ files_seen, files_indexed,
/// files_unchanged, files_skipped, chunks_total, elapsed_ms }`).
#[napi(js_name = "indexCorpus", ts_return_type = "Promise<string>")]
pub fn index_corpus(root: String, full: bool) -> AsyncTask<IndexTask> {
    AsyncTask::new(IndexTask { root, full })
}

/// The hybrid search, run on the libuv thread pool: a long query keeps
/// the event loop (pings, cancellations, other calls) answering.
pub struct SearchTask {
    root: String,
    query: String,
    opts_json: String,
}

impl Task for SearchTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> napi::Result<String> {
        let opts: SearchOptions = if self.opts_json.trim().is_empty() {
            SearchOptions::default()
        } else {
            serde_json::from_str(&self.opts_json)
                .map_err(|e| napi::Error::from_reason(format!("opts parse: {e}")))?
        };
        let result: SearchResult =
            with_store(&self.root, |store| search(store, &self.query, &opts))
                .map_err(napi::Error::from_reason)?;
        serde_json::to_string(&result).map_err(|e| napi::Error::from_reason(format!("json: {e}")))
    }

    fn resolve(&mut self, _env: Env, output: String) -> napi::Result<String> {
        Ok(output)
    }
}

/// Hybrid search, off the main thread. Resolves to the JSON `SearchResult`.
/// Pass an empty string for `opts_json` to use defaults.
#[napi(js_name = "search", ts_return_type = "Promise<string>")]
pub fn search_napi(root: String, query: String, opts_json: String) -> AsyncTask<SearchTask> {
    AsyncTask::new(SearchTask {
        root,
        query,
        opts_json,
    })
}

/// A chunk lookup, run on the libuv thread pool like the search.
pub struct GetChunkTask {
    root: String,
    id_or_topic: String,
    by_topic: bool,
}

impl Task for GetChunkTask {
    type Output = Option<String>;
    type JsValue = Option<String>;

    fn compute(&mut self) -> napi::Result<Option<String>> {
        let result = with_store(&self.root, |store| -> Result<Option<StoredChunk>, String> {
            if self.by_topic {
                store
                    .top_by_topic(&self.id_or_topic)
                    .map_err(|e| e.to_string())
            } else {
                store
                    .get_by_id(&self.id_or_topic)
                    .map_err(|e| e.to_string())
            }
        })
        .map_err(napi::Error::from_reason)?;
        let chunk_opt = result.map_err(napi::Error::from_reason)?;
        match chunk_opt {
            Some(c) => Ok(Some(
                serde_chunk_json(&c).map_err(|e| napi::Error::from_reason(e.to_string()))?,
            )),
            None => Ok(None),
        }
    }

    fn resolve(&mut self, _env: Env, output: Option<String>) -> napi::Result<Option<String>> {
        Ok(output)
    }
}

/// Look up a single chunk by stable id OR — when `by_topic` is true —
/// by heading topic (top-1 BM25 on `heading_path`), off the main thread.
/// Resolves to the chunk's JSON, or null when nothing matches.
#[napi(js_name = "getChunk", ts_return_type = "Promise<string | null>")]
pub fn get_chunk(root: String, id_or_topic: String, by_topic: bool) -> AsyncTask<GetChunkTask> {
    AsyncTask::new(GetChunkTask {
        root,
        id_or_topic,
        by_topic,
    })
}

fn serde_chunk_json(c: &StoredChunk) -> Result<String, serde_json::Error> {
    let v = serde_json::json!({
        "id": c.id,
        "file": c.file,
        "heading_path": c.heading_path,
        "body": c.body,
        "kind": c.kind,
        "package": c.package,
        "line_start": c.line_start,
        "line_end": c.line_end,
    });
    serde_json::to_string(&v)
}

/// `@implements` lookup. Returns JSON `{ sites: Vec<{ file, line }>,
/// truncated }`; `truncated` is true when the walk stopped at its file or
/// byte budget before reading every source root.
#[napi(js_name = "trace")]
pub fn trace_napi(root: String, requirement_id: String) -> napi::Result<String> {
    let idx = scan_dir(Path::new(&root));
    let out = serde_json::json!({
        "sites": idx.lookup(&requirement_id),
        "truncated": idx.truncated,
    });
    serde_json::to_string(&out).map_err(|e| napi::Error::from_reason(format!("json: {e}")))
}

/// Drift audit. Returns JSON `Vec<{ file, stored_mtime, current_mtime }>`.
#[napi(js_name = "auditDrift")]
pub fn audit_drift_napi(root: String) -> napi::Result<String> {
    // Stat each tracked file on disk to compare against the stored mtime.
    let drift = with_store(&root, |store| -> Result<_, String> {
        let mut current: Vec<(String, i64)> = Vec::new();
        // Pull the tracked file list from the store, then stat each.
        // `audit_drift` works against the slice we hand it.
        let tracked = list_tracked_files(store).map_err(|e| e.to_string())?;
        for file in tracked {
            let abs = Path::new(&root).join(&file);
            let mtime = std::fs::metadata(&abs)
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(-1);
            current.push((file, mtime));
        }
        store.audit_drift(&current).map_err(|e| e.to_string())
    })
    .map_err(napi::Error::from_reason)?;
    let drifted = drift.map_err(napi::Error::from_reason)?;
    let out: Vec<_> = drifted
        .into_iter()
        .map(|d| {
            serde_json::json!({
                "file": d.file,
                "stored_mtime": d.stored_mtime,
                "current_mtime": d.current_mtime,
            })
        })
        .collect();
    serde_json::to_string(&out).map_err(|e| napi::Error::from_reason(format!("json: {e}")))
}

fn list_tracked_files(store: &Store) -> Result<Vec<String>, ream_mcp_core::store::StoreError> {
    store.list_tracked_files()
}
