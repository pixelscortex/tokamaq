//! Combined backend library: embedded storage, feature workers, and one bounded
//! Tower service. Desktop uses WebSocket; in-process sessions remain a library API.
//! Application functions remain SDK bundles using call-owned tracked transactions,
//! without SQL or an auto-committing feature capability.

// Embedded datastore startup contains deeply nested engine futures.
#![recursion_limit = "512"]

mod actions;
pub mod auth_provider;
mod backend;
pub use tokamaq_db as data;
mod environment;
mod host;
mod http_actions;
mod http_listener;
pub mod identity;
pub mod local_endpoint;
pub mod machine_wire;
pub mod plugins;
pub mod protocol;
mod schema;
mod service;
pub mod storage;
pub mod volume;
mod web;
pub mod websocket;

pub use actions::{
    RunnerAction, RunnerActionUpstream, RunnerFuture, RunnerHookPlan,
    runner_action_artifact_unavailable,
};
pub use backend::{Backend, BackendConfig};
pub use environment::Snapshot as ActionEnvironment;
pub use service::{Error, Event, Server, Session, SessionSender};

#[cfg(test)]
#[path = "../tests/internal/references.rs"]
mod reference_tests;

#[cfg(test)]
mod tests {
    #[test]
    fn plugin_json_number_round_trips_exactly() {
        let text = "0.018920700000000002";
        let value: serde_json::Value = serde_json::from_str(text).unwrap();

        assert_eq!(serde_json::to_string(&value).unwrap(), text);
    }
}
