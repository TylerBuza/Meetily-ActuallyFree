use super::*;
use serde_json::json;
use std::fs;

fn definition(name: &str, instruction: &str) -> String {
    json!({
        "name": name, "description": "Test structure",
        "sections": [{"title": "Priorities", "instruction": instruction, "format": "list"}]
    })
    .to_string()
}

fn assert_default(catalog: &Catalog, expected: &str) {
    let rows = catalog.list().unwrap();
    assert!(rows
        .iter()
        .all(|row| !row.id.is_empty() && !row.name.is_empty() && !row.description.is_empty()));
    assert_eq!(
        rows.iter()
            .filter(|row| row.is_default)
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        [expected]
    );
    assert_eq!(catalog.resolve(None).unwrap().id, expected);
}

#[test]
fn summary_template_details_retain_instructions_hints_and_extra_fields() {
    let dir = tempfile::tempdir().unwrap();
    let json = json!({
        "name": "Fixture",
        "description": "Custom",
        "extra": {"keep": true},
        "sections": [{
            "title": "Next", "format": "table", "instruction": "List owners",
            "item_format": "Owner | Next", "example_item_format": "Alternative", "extra": 42
        }]
    });
    let open = || Catalog::open(dir.path(), None).unwrap();
    open().save("fixture", &json.to_string(), false).unwrap();
    let details = open().details("fixture").unwrap();
    assert_eq!(details.sections, vec!["Next"]);
    assert_eq!(details.definition, json);
    assert!(open().details("../fixture").is_err());
}

#[test]
fn summary_template_default_reopens_and_explicit_runs_do_not_repin() {
    let root = tempfile::tempdir().unwrap();
    let open = || Catalog::open(root.path(), None).unwrap();
    assert_default(&open(), "standard_meeting");
    for row in open().list().unwrap() {
        assert!(!row.is_custom);
        let selected = open().resolve(Some(&row.id)).unwrap();
        assert_eq!(selected.template.name, row.name);
        assert!(!selected.template.sections.is_empty());
    }
    open().set_default("daily_standup").unwrap();
    assert_default(&open(), "daily_standup");
    let original = definition("Brief", "Choose three risks");
    open().save("brief", &original, false).unwrap();
    open().set_default("brief").unwrap();
    // No list or UI read before the first automatic summary after restart.
    let first = open().resolve(None).unwrap();
    assert_eq!(first.id, "brief");
    assert!(first
        .template
        .to_markdown_structure()
        .contains("**Priorities**"));
    let explicit = open().resolve(Some("daily_standup")).unwrap();
    assert_eq!(explicit.template.name, "Daily Standup");
    assert!(open().resolve(Some("missing")).is_err());
    assert_default(&open(), "brief");
    let rows = serde_json::to_value(open().list().unwrap()).unwrap();
    assert_eq!(
        rows[0],
        json!({
            "id": "brief", "name": "Brief", "description": "Test structure",
            "isDefault": true, "isCustom": true
        })
    );

    let edited = definition("Risk review", "Rank risks by impact");
    open().save("brief", &edited, true).unwrap();
    let second = open().resolve(None).unwrap();
    assert_eq!(second.id, "brief");
    assert_eq!(second.template.name, "Risk review");
    assert!(second
        .template
        .to_section_instructions()
        .contains("Rank risks by impact"));
    open().delete("brief").unwrap();
    assert_default(&open(), "standard_meeting");
    open().save("brief", &edited, false).unwrap();
    assert_default(&open(), "standard_meeting");
    // Deleting or editing the file cannot change an already submitted request.
    assert!(first
        .template
        .to_section_instructions()
        .contains("Choose three risks"));
}

#[test]
fn summary_template_bundled_files_and_old_custom_overrides_are_distinct() {
    let root = tempfile::tempdir().unwrap();
    let bundled = root.path().join("bundled");
    fs::create_dir(&bundled).unwrap();
    fs::write(bundled.join("review.json"), definition("Review", "Bundled")).unwrap();
    let open = || Catalog::open(root.path(), Some(&bundled)).unwrap();
    open().set_default("review").unwrap();
    assert_default(&open(), "review");
    assert!(!open().is_custom("review"));
    let json = definition("My review", "Custom");
    for id in ["review", "standard_meeting", "daily_standup"] {
        assert!(open().save(id, &json, false).is_err());
        assert!(open().save(id, &json, true).is_err());
        assert!(open().delete(id).is_err());
    }
    assert_default(&open(), "review");
    fs::create_dir(root.path().join("templates")).unwrap();
    fs::write(root.path().join("templates/review.json"), &json).unwrap();
    assert!(open().is_custom("review"));
    assert_eq!(open().resolve(None).unwrap().template.name, "My review");
    open().delete("review").unwrap();
    assert_default(&open(), "standard_meeting");
    assert_eq!(
        open().resolve(Some("review")).unwrap().template.name,
        "Review"
    );
    assert!(!open().is_custom("review"));
}

#[test]
fn summary_template_malformed_or_missing_preference_falls_back_safely() {
    let root = tempfile::tempdir().unwrap();
    let open = || Catalog::open(root.path(), None).unwrap();
    let preference = root.path().join("summary-template-default.json");
    fs::write(
        root.path().join("outside.json"),
        definition("Other", "Outside"),
    )
    .unwrap();
    for invalid in [
        "{",
        "null",
        "42",
        "{}",
        "\"\"",
        "\"missing\"",
        "\"../outside\"",
        "\" daily_standup \"",
    ] {
        fs::write(&preference, invalid).unwrap();
        assert_default(&open(), "standard_meeting");
    }
    open()
        .save("brief", &definition("Brief", "Short"), false)
        .unwrap();
    open().set_default("brief").unwrap();
    fs::write(root.path().join("templates/brief.json"), "broken").unwrap();
    assert_default(&open(), "standard_meeting");
    assert!(open().resolve(Some("brief")).is_err());
    fs::remove_file(root.path().join("templates/brief.json")).unwrap();
    assert_default(&open(), "standard_meeting");
    open()
        .save("brief", &definition("New", "Other"), false)
        .unwrap();
    assert_default(&open(), "standard_meeting");
    fs::write(
        root.path().join("templates/standard_meeting.json"),
        "broken",
    )
    .unwrap();
    assert_default(&open(), "standard_meeting");
    assert!(!open().is_custom("standard_meeting"));
    open().set_default("daily_standup").unwrap();
    open().set_default("standard_meeting").unwrap();
    assert_default(&open(), "standard_meeting");
    assert_eq!(
        open().details("standard_meeting").unwrap().name,
        "Standard Meeting Notes"
    );
    assert_eq!(
        open()
            .resolve(Some("standard_meeting"))
            .unwrap()
            .template
            .name,
        "Standard Meeting Notes"
    );
    assert!(open()
        .resolve(None)
        .unwrap()
        .template
        .to_markdown_structure()
        .contains("Key Decisions"));
    assert_eq!(
        fs::read_to_string(root.path().join("templates/standard_meeting.json")).unwrap(),
        "broken"
    );
}

#[test]
fn summary_template_collisions_bad_edits_and_invalid_ids_leave_files_intact() {
    let root = tempfile::tempdir().unwrap();
    let open = || Catalog::open(root.path(), None).unwrap();
    let json = definition("Keep", "Original");
    open().save("keep", &json, false).unwrap();
    open().set_default("keep").unwrap();
    for id in ["", "../keep", r"..\keep", "/keep", "missing", "keep.json"] {
        assert!(open().details(id).is_err());
        assert!(open().resolve(Some(id)).is_err());
        assert!(open().set_default(id).is_err());
        assert!(open().save(id, &json, true).is_err());
        assert!(open().delete(id).is_err());
    }
    let other = definition("Collision", "Replacement");
    for id in ["", "keep", "KEEP", "../keep", r"..\keep", "/keep"] {
        assert!(open().save(id, &other, false).is_err());
    }
    assert!(open().save("keep", "invalid json", true).is_err());
    assert!(open()
        .save("keep", &definition("", "Invalid"), true)
        .is_err());
    assert!(open()
        .save("keep", &definition("Keep", " \t"), true)
        .is_err());
    let manual = root.path().join("templates/Keep copy.json");
    fs::write(&manual, &json).unwrap();
    open().save("Keep copy", &other, true).unwrap();
    assert_eq!(fs::read_to_string(&manual).unwrap(), other);
    open().delete("Keep copy").unwrap();
    assert_eq!(
        fs::read_to_string(root.path().join("templates/keep.json")).unwrap(),
        json
    );
    assert_default(&open(), "keep");
}

#[test]
fn summary_template_io_errors_do_not_report_success_or_destroy_a_pinned_file() {
    let root = tempfile::tempdir().unwrap();
    let open = || Catalog::open(root.path(), None).unwrap();
    let json = definition("Keep", "Original");
    open().save("keep", &json, false).unwrap();
    open().set_default("keep").unwrap();
    // A failed deletion after discovery also restores the preference.
    let catalog = open();
    let file = root.path().join("templates/keep.json");
    fs::remove_file(&file).unwrap();
    assert!(catalog.delete("keep").is_err());
    fs::write(&file, &json).unwrap();
    assert_default(&open(), "keep");
    let preference = root.path().join("summary-template-default.json");
    fs::remove_file(&preference).unwrap();
    fs::create_dir(&preference).unwrap();
    assert!(open().set_default("daily_standup").is_err());
    assert!(open().resolve(None).is_err());
    assert!(open().delete("keep").is_err());
    assert_eq!(fs::read_to_string(&file).unwrap(), json);
    assert_eq!(open().resolve(Some("keep")).unwrap().id, "keep");
}
