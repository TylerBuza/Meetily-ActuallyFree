# Meeting Summary Templates

This directory contains template definitions for meeting summary generation.

## Embedded templates

The app also discovers other bundled `.json` files in this directory.

### 1. `daily_standup.json`
Time-boxed daily updates template designed for engineering/product teams.

**Sections:**
- Date
- Attendees
- Yesterday (completed work)
- Today (planned work)
- Blockers
- Notes

### 2. `standard_meeting.json`
General-purpose meeting notes template focusing on key outcomes and actions.

**Sections:**
- Summary
- Key Decisions
- Action Items
- Discussion Highlights

## Template Structure

Each template JSON file follows this schema:

```json
{
  "name": "Decision review",
  "description": "Record decisions and their owners.",
  "sections": [
    {
      "title": "Decisions",
      "instruction": "List each decision with its owner if one was named",
      "format": "list",
      "item_format": "**Decision** — Owner"
    }
  ]
}
```

## Custom Templates

Use **Settings → Summaries → Summary templates** to create, edit and delete
templates or choose the default. For storage, fallback and submission behavior
see [Summary templates](../../../docs/SUMMARY_TEMPLATES.md).
Custom files live under `templates/` in `paths::install_data_root()`:

- **macOS**: `~/Library/Application Support/Meetily/templates/`
- **Windows/Linux**: `<exe dir>/data/templates/` when writable, otherwise
  `Meetily/templates/` under the OS data directory.

Pre-existing custom files with a matching filename override the built-in
definition. New templates in the editor receive unique IDs.

## Template Fields

### Root Level
- `name` (required): Display name for the template
- `description` (required): Brief explanation of the template's use case
- `sections` (required): Array of section definitions

### Section Object
- `title` (required): Section heading text
- `instruction` (required): LLM guidance for this section
- `format` (required): One of `"paragraph"`, `"list"`, `"table"` or `"string"`
- `item_format` (optional): Markdown formatting hint for list items (e.g., table structure)
- `example_item_format` (optional): Alternative formatting hint

## Usage in Code

Templates are loaded using the `templates` module:

```rust
use crate::summary::templates;

// Get a specific template
let template = templates::get_template("daily_standup")?;

// List available templates
let available = templates::list_templates();

// Validate custom template JSON
let custom_json = std::fs::read_to_string("custom.json")?;
let validated = templates::validate_and_parse_template(&custom_json)?;
```
