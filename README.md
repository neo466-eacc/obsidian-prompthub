# PromptHub

Collect the user prompts you send to local AI coding tools and organize them by platform, project and session inside Obsidian.

[中文说明](README.zh-CN.md) · [Privacy](PRIVACY.md) · [Contributing](CONTRIBUTING.md) · [MIT license](LICENSE)

## Screenshots

Filter collected prompts by AI tool in the sidebar.

![PromptHub sidebar platform filter](pics/platform-filter.png)

Hover over the heading rail to browse the current note's outline.

![PromptHub floating heading outline](pics/heading-outline.png)

The screenshots have been cropped and redacted to protect local paths, session identifiers and unrelated project names.

## 0.10.4: responsive prompt headings

Generated notes use a heading, an italic date, and the original prompt in a code block. Markdown retains the full cleaned heading instead of a fixed character limit. Reading view and Live Preview fit each heading to one line at the actual pane width, with an ellipsis only when needed; hover to see the full label. The active heading line and source mode wrap normally for editing. Ordinary notes and prompt code blocks are unchanged. After updating, run Sync once to refresh existing generated notes and add their scoped style marker.

## Features

- Collect user prompts from Codex, Claude Code, Antigravity, Cursor, WorkBuddy and opencode.
- Browse projects and sessions in a sidebar, or switch to a recent-prompts view.
- Search collected prompts, copy them, or insert them into a note.
- Optionally generate one Markdown note per session.
- Incremental and live synchronization, with background parsing where supported.
- Keep collected assets when their original sessions disappear; cleanup requires an explicit action.
- Best-effort credential redaction, enabled by default.
- An optional outline for the current note, including popout windows.

Projects and sessions start collapsed. Click, Enter or Space expands them. Session menus support the context-menu key and Shift+F10.

## Requirements and platform status

PromptHub is desktop-only. Mobile is unsupported because the plugin reads local files outside the vault using Node.js APIs.

The manifest declares Obsidian 1.7.2 or newer. Isolated host checks covered the official Obsidian application packages 1.7.7 and 1.15.1 on macOS Apple Silicon using a current Electron installer. This is not a test of the exact 1.7.2 installer. The maintainer reports Windows testing without observed issues. Linux and Intel Mac have not had real Obsidian acceptance testing. Cross-platform fixtures supplement these checks.

## Supported sources

| Tool | Default data root | Optional environment setting |
| --- | --- | --- |
| Codex | `~/.codex` | `CODEX_HOME` |
| Claude Code | `~/.claude` | `CLAUDE_CONFIG_DIR` |
| Antigravity | `~/.gemini/antigravity` | Configure the path manually |
| Cursor | `~/.cursor` | Configure the path manually |
| WorkBuddy | `~/.workbuddy-ai`, with legacy `~/.workbuddy` support | Configure the path manually |
| opencode | `~/.local/share/opencode` | `XDG_DATA_HOME/opencode` |

Paths configured in PromptHub take precedence over environment variables and defaults. Desktop apps may not inherit a terminal's environment; configure a path manually when needed. A source that is disabled, missing or unreadable does not cause its saved assets to be deleted.

## Installation

Community Directory submission is a separate process. Until a listing is available, use manual installation:

1. Download the plugin ZIP from this repository's **Releases** page, or build it from source.
2. Extract the `prompthub` folder into `<vault>/<config directory>/plugins/`.
3. Enable PromptHub under **Settings → Community plugins**.
4. Review enabled sources and privacy settings, then open the sidebar and run Sync.

For an ordinary vault the configuration directory is `.obsidian`. The plugin folder must be named `prompthub`, matching its manifest ID.

Community installation needs `main.js`, `manifest.json` and `styles.css`. The parser worker is embedded in `main.js`; no additional download or dependency installation occurs at runtime. Local packages include an optional `parse-worker.js` diagnostic sidecar and license notices. Its build location is `dist/parse-worker.js`.

## Use and data retention

Enable the sources you need and use the sidebar's sync action or the Sync command. Live synchronization watches selected source directories and combines bursts of changes. You can override each source root in settings.

The index is the saved prompt library. Optional Markdown mirrors provide one note per session in a vault-relative output folder. These are generated notes: synchronization may replace their body. Keep personal annotations in separate notes.

Deleting a source conversation marks already collected assets as expired rather than erasing them. Rebuilding the index preserves collected prompts and note mappings while rescanning available sources. Explicit cleanup asks for confirmation, keeps an index backup and follows Obsidian's file-deletion preference. Failed writes remain eligible for retry.

## Privacy

Agent histories live outside the vault, so PromptHub needs read-only access to those configured directories. It collects user prompts and reads metadata for grouping; some formats require traversing records that are not retained as prompts. It does not write to or delete original Agent session files.

The plugin makes no network requests and sends no telemetry. Opening a source location is an explicit action through the operating system's file manager. The plugin does not execute Agent commands.

The index, backups and generated notes are **plaintext**. Vault synchronization or backups may copy them to other devices or services. Redaction recognizes common credential patterns but cannot guarantee complete removal. Exact source paths and session IDs remain unredacted in the index so later synchronization can locate the original records; they may reveal directory names or usernames. Inspect exported content before sharing. See [PRIVACY.md](PRIVACY.md).

## Resource limits

- JSONL lines are limited to 8 MiB. An oversized or incomplete candidate record fails visibly and retains its previous cursor for retry.
- SQLite/WAL files use read-only paging, an 8 MiB page cache and a 16 MiB record limit. WAL maps and table traversal each allow up to 131,072 entries. Oversized inputs fail explicitly rather than being silently truncated.
- The default source-file limit is 1,024 MB. This is not a peak-memory guarantee: retained prompts, indexes and decoded content still consume memory.
- Database changes during reading abort the attempt; file handles close on both success and failure.
- Vault-relative output paths are validated. Symlinks leading outside the vault are rejected; links within it are supported. Validation is not an atomic security boundary against another local process changing the filesystem concurrently.

## Development

Use Node.js 22 and the committed lockfile. Packaging requires `zip` and `unzip`. Clean installation has been checked with npm 10 and npm 11.

```sh
npm ci --ignore-scripts
npm run typecheck
npm run lint
npm test
npm run package
```

`npm test` runs fixture-based tests and publication checks. It does not intentionally scan your real Agent histories. Test credentials, paths and prompts are synthetic.

Real-data tests are a separate, explicit opt-in. They read local histories and can print private content; do not attach their logs to public issues:

```sh
PROMPTHUB_TEST_REAL_DATA=1 npm run test:real
```

On PowerShell, set `$env:PROMPTHUB_TEST_REAL_DATA='1'` before the command. Tests that inspect an existing PromptHub index also require `PROMPTHUB_TEST_INDEX` to name that index explicitly. Individual legacy parsing test commands may read local data; inspect their source before invoking them directly.

Build output is in `release/prompthub/` and `release/prompthub-0.10.2.zip`. These are local artifacts, not an automatically published GitHub Release. See [release instructions](docs/RELEASING.md).

When switching between current ESLint and an older official review tool, run `npm run review:prepare` immediately before the older tool. It removes only an incompatible generated API cache; all rules remain enabled. Public tooling checks do not guarantee Community Directory acceptance.

## License

MIT. Copyright © 2026 Neo. Third-party notices are preserved in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) and distributed JavaScript.

## Support

如果您觉得这个插件对您的学习有所帮助，欢迎请作者喝杯咖啡！

PromptHub is free. Donations are voluntary and do not unlock or restrict any features.

<p align="center">
  <img src="pics/IMG_3614.JPG" alt="WeChat appreciation code" width="280">
</p>
