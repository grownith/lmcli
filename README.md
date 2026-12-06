# lmcli

Use the local [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) as a VS Code language model chat provider.

## Features

- Registers a **Claude CLI** language model provider for VS Code chat.
- Lists the models reported by your installed Claude CLI, falling back to the CLI default model.
- Streams responses and resumes the same CLI session across turns of a conversation.

## Requirements

- The `claude` CLI installed and signed in.

## Extension Settings

- `lmcli.claudeCliPath`: Path to the Claude CLI executable (default `claude`).
- `lmcli.claudeCliArgs`: Extra arguments appended to every Claude CLI call (e.g. `--permission-mode acceptEdits`).
