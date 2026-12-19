use super::{defaults, Template};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tempfile::NamedTempFile;

const STANDARD: &str = "standard_meeting";
const PREFERENCE: &str = "summary-template-default.json";

// Serialize the catalog snapshot with mutations, including both parts of deleting
// the default. Never keep the lock during a model request or database operation.
static BUNDLED_DIR: Mutex<Option<PathBuf>> = Mutex::new(None);

pub fn set_bundled_templates_dir(path: PathBuf) {
    *BUNDLED_DIR.lock().unwrap_or_else(|e| e.into_inner()) = Some(path);
}

fn access_catalog<T>(operation: impl FnOnce(&Catalog) -> Result<T, String>) -> Result<T, String> {
    let bundled = BUNDLED_DIR
        .lock()
        .map_err(|_| "Template catalog unavailable")?;
    let catalog = Catalog::open(&crate::paths::install_data_root(), bundled.as_deref())?;
    operation(&catalog)
}

pub(crate) async fn with_catalog<T: Send + 'static>(
    operation: impl FnOnce(&Catalog) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(move || access_catalog(operation))
        .await
        .map_err(|_| "Could not access summary templates")?
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateInfo {
    pub id: String,
    pub name: String,
    pub description: String,
    pub is_custom: bool,
    pub is_default: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct TemplateDetails {
    pub id: String,
    pub name: String,
    pub description: String,
    /// Preserve the section titles returned by earlier versions of the command.
    pub sections: Vec<String>,
    /// The editor must retain hints and fields outside the current Rust schema.
    pub definition: serde_json::Value,
}

/// A run owns both the ID used by the cache and the exact instructions it read.
pub(crate) struct ResolvedTemplate {
    pub id: String,
    pub template: Template,
}

enum Source {
    Embedded(&'static str),
    Bundled(PathBuf),
    Custom(PathBuf),
}

impl Source {
    fn read(&self) -> Result<String, String> {
        match self {
            Self::Embedded(json) => Ok(json.to_string()),
            Self::Bundled(path) | Self::Custom(path) => {
                fs::read_to_string(path).map_err(|e| format!("Could not read template: {e}"))
            }
        }
    }
}

pub(crate) struct Catalog {
    root: PathBuf,
    // IPC and saved preferences are lookup keys, never paths. In particular, an
    // existing custom filename must not be slugified into another file on edit.
    sources: BTreeMap<String, Source>,
}

impl Catalog {
    pub(crate) fn open(root: &Path, bundled: Option<&Path>) -> Result<Self, String> {
        let mut sources = defaults::get_builtin_templates()
            .into_iter()
            .map(|(id, json)| (id.to_owned(), Source::Embedded(json)))
            .collect::<BTreeMap<_, _>>();
        if let Some(dir) = bundled {
            discover(dir, Source::Bundled, &mut sources)?;
        }
        discover(&root.join("templates"), Source::Custom, &mut sources)?;
        let mut catalog = Self {
            root: root.into(),
            sources,
        };
        // A broken legacy override must not disable Standard. All callers,
        // including the picker, details and explicit runs, see the same fallback.
        if !matches!(catalog.sources.get(STANDARD), Some(Source::Embedded(_)))
            && catalog.load(STANDARD).is_err()
        {
            catalog.sources.insert(
                STANDARD.into(),
                Source::Embedded(defaults::STANDARD_MEETING),
            );
        }
        Ok(catalog)
    }

    pub(crate) fn is_custom(&self, id: &str) -> bool {
        matches!(self.sources.get(id), Some(Source::Custom(_)))
    }

    fn read(&self, id: &str) -> Result<String, String> {
        self.sources
            .get(id)
            .ok_or("Template no longer available")?
            .read()
    }

    fn load(&self, id: &str) -> Result<Template, String> {
        validate_and_parse_template(&self.read(id)?)
    }

    pub(crate) fn details(&self, id: &str) -> Result<TemplateDetails, String> {
        let json = self.read(id)?;
        let template = validate_and_parse_template(&json)?;
        Ok(TemplateDetails {
            id: id.into(),
            name: template.name,
            description: template.description,
            sections: template.sections.into_iter().map(|s| s.title).collect(),
            definition: serde_json::from_str(&json).map_err(|e| e.to_string())?,
        })
    }

    fn preference(&self) -> Result<Option<String>, String> {
        match fs::read(self.root.join(PREFERENCE)) {
            Ok(bytes) => Ok(serde_json::from_slice::<String>(&bytes).ok()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("Could not read the default summary template: {e}")),
        }
    }

    pub(crate) fn resolve(&self, requested: Option<&str>) -> Result<ResolvedTemplate, String> {
        if let Some(id) = requested {
            // Never silently substitute a different structure for a one-off choice.
            return Ok(ResolvedTemplate {
                id: id.into(),
                template: self.load(id).map_err(|_| {
                    "Selected summary template is unavailable. Choose another template and try again."
                })?,
            });
        }
        if let Some(id) = self.preference()? {
            if let Ok(template) = self.load(&id) {
                return Ok(ResolvedTemplate { id, template });
            }
        }
        Ok(ResolvedTemplate {
            id: STANDARD.into(),
            template: self.load(STANDARD)?,
        })
    }

    pub(crate) fn list(&self) -> Result<Vec<TemplateInfo>, String> {
        let default = self.resolve(None)?;
        let mut rows = Vec::new();
        for id in self.sources.keys() {
            let Ok(template) = self.load(id) else {
                continue;
            };
            rows.push(TemplateInfo {
                is_default: id == &default.id,
                is_custom: self.is_custom(id),
                id: id.clone(),
                name: template.name,
                description: template.description,
            });
        }
        Ok(rows)
    }

    pub(crate) fn set_default(&self, id: &str) -> Result<(), String> {
        self.load(id)?;
        self.write_default(id)
    }

    fn write_default(&self, id: &str) -> Result<(), String> {
        let json = serde_json::to_vec(id).map_err(|e| e.to_string())?;
        write_atomic(&self.root.join(PREFERENCE), &json, true)
            .map_err(|e| format!("Could not save the default summary template: {e}"))
    }

    pub(crate) fn save(&self, id: &str, json: &str, editing: bool) -> Result<String, String> {
        validate_and_parse_template(json)?;
        let path = if editing {
            self.custom_path(id)?.to_owned()
        } else {
            if id.is_empty()
                || !id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
            {
                return Err("Invalid template ID".into());
            }
            if self.sources.keys().any(|key| key.eq_ignore_ascii_case(id)) {
                return Err("A template with this ID already exists. Choose another name.".into());
            }
            // Reusing the ID of a file removed outside the app must not silently
            // select the new template as the default.
            self.clear_default_if_pinned(id)?;
            self.root.join("templates").join(format!("{id}.json"))
        };
        write_atomic(&path, json.as_bytes(), editing)
            .map_err(|e| format!("Could not save the custom template: {e}"))?;
        Ok(id.to_owned())
    }

    fn custom_path(&self, id: &str) -> Result<&Path, String> {
        match self.sources.get(id) {
            Some(Source::Custom(path)) => Ok(path),
            _ => Err("Only existing custom templates can be changed".into()),
        }
    }

    fn clear_default_if_pinned(&self, id: &str) -> Result<bool, String> {
        let pinned = self.preference()?.as_deref() == Some(id);
        if pinned {
            fs::remove_file(self.root.join(PREFERENCE))
                .map_err(|e| format!("Could not clear the default summary template: {e}"))?;
        }
        Ok(pinned)
    }

    pub(crate) fn delete(&self, id: &str) -> Result<(), String> {
        let path = self.custom_path(id)?;
        // Clear first: a failed preference write leaves the file alone. Restore
        // the previous preference if the file itself cannot be removed.
        let pinned = self.clear_default_if_pinned(id)?;
        if let Err(error) = fs::remove_file(path) {
            if pinned {
                self.write_default(id)?;
            }
            return Err(format!("Could not delete the custom template: {error}"));
        }
        Ok(())
    }
}

// Retain the synchronous Rust API for callers outside Tauri. Commands use
// with_catalog so disk access stays on the blocking pool and errors reach the UI.
pub fn get_template(id: &str) -> Result<Template, String> {
    access_catalog(|catalog| catalog.load(id))
}

pub fn list_template_ids() -> Vec<String> {
    access_catalog(|catalog| Ok(catalog.sources.keys().cloned().collect())).unwrap_or_default()
}

pub fn list_templates() -> Vec<(String, String, String)> {
    access_catalog(Catalog::list)
        .unwrap_or_default()
        .into_iter()
        .map(|row| (row.id, row.name, row.description))
        .collect()
}

pub fn save_custom_template(id: &str, json: &str) -> Result<String, String> {
    access_catalog(|catalog| catalog.save(id, json, catalog.is_custom(id)))
}

pub fn delete_custom_template(id: &str) -> Result<(), String> {
    access_catalog(|catalog| catalog.delete(id))
}

pub fn is_custom_template(id: &str) -> bool {
    access_catalog(|catalog| Ok(catalog.is_custom(id))).unwrap_or(false)
}

fn discover(
    dir: &Path,
    source: fn(PathBuf) -> Source,
    sources: &mut BTreeMap<String, Source>,
) -> Result<(), String> {
    let unavailable = |e| format!("Could not list summary templates: {e}");
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(unavailable(e)),
    };
    for entry in entries {
        let entry = entry.map_err(unavailable)?;
        let name = entry.file_name();
        let Some(id) = name.to_str().and_then(|s| s.strip_suffix(".json")) else {
            continue;
        };
        if !id.trim().is_empty() && entry.file_type().map_err(unavailable)?.is_file() {
            sources.insert(id.to_owned(), source(entry.path()));
        }
    }
    Ok(())
}

fn write_atomic(path: &Path, bytes: &[u8], replace: bool) -> io::Result<()> {
    let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(parent)?;
    let mut staged = NamedTempFile::new_in(parent)?;
    staged.write_all(bytes)?;
    staged.as_file().sync_all()?;
    if replace {
        staged.persist(path)?;
    } else {
        staged.persist_noclobber(path)?;
    }
    Ok(())
}

pub fn validate_and_parse_template(json: &str) -> Result<Template, String> {
    let template: Template =
        serde_json::from_str(json).map_err(|e| format!("Failed to parse template JSON: {e}"))?;
    template.validate()?;
    Ok(template)
}
