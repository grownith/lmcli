# Change Log

All notable changes to the "lmcli" extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.

## [0.1.2] - 2026-12-07

### Added
- Context size choice (standard / 1M) for models that offer a `[1m]` variant; Haiku excluded.
- Model hover notes: a plan limit that names the model (e.g. a per-model weekly limit) shows as info, or as a warning at 80% or more; older models note they sit under "more" in `/model`.
- Model context windows read from the CLI's local `/context` (no API call), re-checked when the CLI version changes.
- Session Info and the usage popup update after `/context`, `/compact` and other local commands.
- Usage popup data is shared live across VS Code windows through VS Code's own storage; no extra files.
- Plan usage loads on startup and is skipped when another window refreshed it in the last 5 minutes.
- Build tasks: `npm run package` and `npm run install-local` (default build task).

### Changed
- Status bar shows plan usage (`Session % · Week %`) instead of context tokens; tokens stay in the popup.
- Thinking effort shows in the model picker's effort section.
- The CLI's default model is the default pick; older models the CLI lists under "more" start hidden in the picker (enable them in Manage Models).

### Fixed
- Pressing Stop while a tool call was pending left the CLI process waiting for up to 30 minutes, and the next message resumed the same session alongside it. The old run is now stopped before the session is resumed.

## [0.1.0] - 2026-12-07

- Initial public release.
- Claude CLI models in the VS Code chat model picker, with real context windows.
- VS Code chat tools exposed to the CLI over a local MCP server; CLI built-in tools disabled.
- Image and PDF attachments.
- Thinking blocks and per-model thinking effort.
- Session resume via stateful markers; compacted conversations start a fresh session.
- Usage in Session Info and a status bar popup with plan quota.
- `/usage`, `/context` and `/compact` commands.
- Stop sends an interrupt to the CLI.