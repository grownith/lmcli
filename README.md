# Claude Code CLI Provider for Copilot Chat (unofficial)

Use your locally installed [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) as a language model in VS Code chat. The CLI acts purely as the model: every tool call (file edits, search, terminal, MCP tools) runs through VS Code's own chat tools, with VS Code's normal approval prompts.

> This is a community project. It is not affiliated with or endorsed by Anthropic or Microsoft.

## Features

- **Claude models in the chat model picker**, listed from your installed CLI, with each model's real context window.
- **VS Code tools**: the tools VS Code offers the chat are exposed to the CLI through a local MCP server; the CLI's own built-in tools are disabled.
- **Attachments**: images (PNG, JPEG, GIF, WebP) and PDFs are sent to the model.
- **Thinking**: the model's thinking streams into a collapsible block.
- **Thinking effort**: pick Low / Medium / High / Extra High / Max per model in the model picker.
- **Session resume**: each conversation continues the same CLI session; after *Compact Conversation* the compacted history starts a fresh session.
- **Usage**: the chat's Session Info shows context usage; the status bar item shows context, last-turn tokens and cost, and plan quota from `/usage` on hover.
- **CLI commands** in the `/` menu: `/usage`, `/context`, `/compact`, and `/login` to log in or switch account in your browser.
- **Stop** interrupts the CLI cleanly, and kills the process tree if it does not exit.

## Requirements

- VS Code 1.120 or later with GitHub Copilot Chat.
- The `claude` CLI installed and signed in (`claude` must run from a terminal).

## Usage

1. Open the chat, open the model picker, and choose a model under **Claude CLI**.
2. Hover the status bar item to see context and plan usage; click it to refresh.

## Extension Settings

- `lmcli.claudeCliPath`: path to the Claude CLI executable (default `claude`).
- `lmcli.claudeCliArgs`: extra arguments appended to every Claude CLI call (e.g. `--model sonnet`).

## Known limitations

- Uses VS Code chat behaviour that is not part of the stable extension API (usage data parts, thinking parts, model configuration, prompt file contributions). A VS Code update may change these.
- Plan usage is parsed from the text output of `/usage` and may break if its wording changes.
- Usage counts against your own Claude plan or API account.

## Logs

Open the **Output** panel and pick **lmcli Claude CLI** to see each CLI command and per-turn usage.
