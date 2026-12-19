//! Meeting summary template management
//!
//! This module provides a flexible template system for generating meeting summaries.
//! It supports both built-in templates (embedded in the binary) and custom user templates
//! (loaded from the application data directory).
//!
//! Each command opens the current catalog under `with_catalog`. Custom files take
//! precedence over bundled resources, then embedded defaults. Resolving `None`
//! at summary submission reads the saved preference without needing a WebView.
//!
//! # Custom Templates
//!
//! Users can add custom templates to:
//! - macOS: `~/Library/Application Support/Meetily/templates/`
//! - Windows/Linux: `<exe dir>/data/templates/` when install-local storage is writable
//!
//! Custom templates must follow the JSON schema defined in `types::Template`.

mod defaults;
mod loader;
mod types;

pub use loader::{
    delete_custom_template, get_template, is_custom_template, list_template_ids, list_templates,
    save_custom_template, set_bundled_templates_dir, validate_and_parse_template, TemplateDetails,
    TemplateInfo,
};
pub(crate) use loader::{with_catalog, Catalog, ResolvedTemplate};
pub use types::{Template, TemplateSection};

#[cfg(test)]
mod tests;
