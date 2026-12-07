# Change Log

All notable changes to the "lmcli" extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.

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