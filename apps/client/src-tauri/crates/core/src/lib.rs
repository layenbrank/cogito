pub mod agent_route;
pub mod album;
pub mod asset;
pub mod automation;
pub mod bookmark;
pub mod calendar;
pub mod cost;
pub mod countdown;
pub mod dict;
pub mod directive_draft;
pub mod exception;
pub mod gallery;
pub mod knowledge;
pub mod magnetic_tile;
pub mod mirror;
pub mod overlay;
pub mod reminder;
pub mod signboard;
pub mod signboard_automation;
pub mod signboard_check;
pub mod signboard_column;
pub mod signboard_entry;
pub mod signboard_entry_asset;
pub mod signboard_tag;
pub mod signboard_tagged;
pub mod tools;

pub mod agent_plan {
    mod service;
    pub use service::Service;
}

pub mod agent_goal {
    mod service;
    pub use service::Service;
}

#[allow(non_snake_case)]
pub mod agent_composer_queue {
    mod service;
    pub use service::Service;
}

#[allow(non_snake_case)]
pub mod agent_workspace {
    mod service;
    pub use service::Service;
}

#[allow(non_snake_case)]
pub mod agent_workspace_folder {
    mod service;
    pub use service::Service;
}

#[allow(non_snake_case)]
pub mod agent_session {
    mod service;
    pub use service::{
        BindP, Binding, BoundSession, DEFAULT_ROUTE_TIER, ReadBindingP, SESSION_ORIGIN_MAIN,
        SESSION_ORIGIN_SUBAGENT, Service,
    };
}

#[allow(non_snake_case)]
pub mod agent_message {
    mod service;
    pub use service::Service;
}

#[allow(non_snake_case)]
pub mod agent_provider {
    mod service;
    pub use service::Service;
}

#[allow(non_snake_case)]
pub mod agent_usage {
    mod service;
    pub use service::Service;
}

pub use exception::{CommandResult, Exception};
