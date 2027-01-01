//! Local multi-provider translation proxy (`OpenAI` <-> `Anthropic`) in Rust.
//!
//! Laid out as a hexagon:
//!
//! - [`domain`]: the model and rules (config, routing, format translation),
//!   free of I/O;
//! - [`ports`]: the traits the application needs from the outside world;
//! - [`application`]: the use cases, written against ports and domain only;
//! - [`adapters`]: HTTP/CLI/watcher on the driving side, storage, upstream
//!   HTTP, processes and events on the driven side;
//! - [`bootstrap`]: the composition root wiring adapters into ports.

/// The tracing target used by every log line the proxy emits. Kept on a single
/// target so operators can filter the whole application with one
/// `RUST_LOG=local_proxy=...` entry.
pub const LOG_TARGET: &str = "local_proxy";

/// The version this binary reports to clients. A debug build says so: it may
/// hold what the next release will, so the mod's minimum does not apply to it.
pub const VERSION: &str = if cfg!(debug_assertions) {
    concat!(env!("CARGO_PKG_VERSION"), "-dev")
} else {
    env!("CARGO_PKG_VERSION")
};

/// Number of the contract between the proxy and the Claude Code mod.
///
/// Reported as `api` next to the version. Raise it, here and in the mod, only
/// when a change breaks the other side: the mod refuses any other number.
pub const MOD_API: u32 = 1;

pub mod adapters;
pub mod application;
pub mod bootstrap;
pub mod domain;
pub mod ports;

/// Global lock that serializes unit tests mutating process-global state (the
/// current working directory and environment variables), preventing races
/// between parallel test threads.
#[cfg(test)]
pub(crate) static TEST_STATE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
