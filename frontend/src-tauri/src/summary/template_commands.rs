use crate::summary::templates::{self, with_catalog, Catalog};
pub use crate::summary::templates::{TemplateDetails, TemplateInfo};
use tauri::Runtime;

/// Lists all available templates
///
/// Returns templates from both built-in (embedded) and custom (user data directory) sources.
/// Templates are automatically discovered - no code changes needed to add new templates.
///
/// # Returns
/// Metadata, editability and the effective default in a single snapshot
#[tauri::command]
pub async fn api_list_templates<R: Runtime>(
    _app: tauri::AppHandle<R>,
) -> Result<Vec<TemplateInfo>, String> {
    with_catalog(Catalog::list).await
}

#[tauri::command]
pub async fn api_set_default_template(template_id: String) -> Result<(), String> {
    with_catalog(move |catalog| catalog.set_default(&template_id)).await
}

/// Gets detailed information about a specific template
///
/// # Arguments
/// * `template_id` - Template identifier (e.g., "daily_standup")
///
/// # Returns
/// TemplateDetails with full template structure
#[tauri::command]
pub async fn api_get_template_details<R: Runtime>(
    _app: tauri::AppHandle<R>,
    template_id: String,
) -> Result<TemplateDetails, String> {
    with_catalog(move |catalog| catalog.details(&template_id)).await
}

/// Validates a custom template JSON string
///
/// Useful for template editor UI or validation before saving custom templates
///
/// # Arguments
/// * `template_json` - Raw JSON string of the template
///
/// # Returns
/// Ok(template_name) if valid, Err(error_message) if invalid
#[tauri::command]
pub async fn api_validate_template<R: Runtime>(
    _app: tauri::AppHandle<R>,
    template_json: String,
) -> Result<String, String> {
    templates::validate_and_parse_template(&template_json).map(|template| template.name)
}

/// Creation never overwrites. Explicit edits keep the original ID on rename.
#[tauri::command]
pub async fn api_save_custom_template<R: Runtime>(
    _app: tauri::AppHandle<R>,
    template_id: String,
    template_json: String,
    editing: Option<bool>,
) -> Result<String, String> {
    with_catalog(move |catalog| {
        catalog.save(&template_id, &template_json, editing.unwrap_or(false))
    })
    .await
}

/// Deletes a custom user template by id.
///
/// Only user-defined templates can be deleted; built-in templates are untouched.
#[tauri::command]
pub async fn api_delete_custom_template<R: Runtime>(
    _app: tauri::AppHandle<R>,
    template_id: String,
) -> Result<(), String> {
    with_catalog(move |catalog| catalog.delete(&template_id)).await
}

/// Returns whether a template id is a user-defined custom template (editable/deletable).
#[tauri::command]
pub async fn api_is_custom_template<R: Runtime>(
    _app: tauri::AppHandle<R>,
    template_id: String,
) -> Result<bool, String> {
    with_catalog(move |catalog| Ok(catalog.is_custom(&template_id))).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_validate_template_valid() {
        let valid_json = r#"
        {
            "name": "Test Template",
            "description": "A test template",
            "sections": [
                {
                    "title": "Summary",
                    "instruction": "Provide a summary",
                    "format": "paragraph"
                }
            ]
        }"#;

        // Mock app handle would be needed for actual testing
        // For now, test the validation logic directly
        let result = templates::validate_and_parse_template(valid_json);
        assert!(result.is_ok());
    }

    #[tokio::test]
    async fn test_validate_template_invalid() {
        let invalid_json = "invalid json";

        let result = templates::validate_and_parse_template(invalid_json);
        assert!(result.is_err());
    }
}
