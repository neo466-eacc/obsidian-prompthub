# Changelog

## 0.10.4 — 2027-01-01

- Fit generated prompt headings to the actual pane width in reading view and Live Preview, replacing fixed character truncation.
- Keep the complete cleaned heading in Markdown and expose it on hover; preserve normal wrapping for the active editor line and source mode.
- Use the layout heading → italic date → verbatim code block. Keep ordinary notes and prompt bodies unchanged.
- Add Unicode, migration, generated-note styling, tooltip, and isolated Obsidian UI regression coverage.
- Run Sync once after upgrading to update existing generated notes.

## 0.10.2 — prepared release

- Collect prompts from six local AI coding tools and retain them when source sessions disappear.
- Preserve full prompt text, redact common credential patterns and isolate metadata in generated Markdown.
- Read SQLite/WAL through bounded, read-only page access; validate changed snapshots and close file handles.
- Improve worker shutdown, live synchronization, index recovery and failed-mirror retries.
- Start projects and sessions collapsed and support keyboard access to session actions.
- Use owned DOM menus that close with their view or plugin, including popout windows.
- Support searchable setting definitions while preserving the legacy settings page.
- Prepare public English and Chinese documentation, license notices, synthetic examples and fixture-first tests.

This changelog describes the prepared version. It does not assert that a GitHub Release or Community Directory listing already exists.
