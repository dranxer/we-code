# we-code

A terminal AI coding agent inspired by OpenCode. To understand the code, read
[How it works inside](docs/HOW-IT-WORKS.md) and the
[System Design & Interview Guide](docs/SYSTEM-DESIGN-AND-INTERVIEWS.md).

## Install & Start

Needs Node 24 or later and [ripgrep](https://github.com/BurntSushi/ripgrep).

Install globally from GitHub (once the repo is public):

    npm install -g https://github.com/dranxer/we-code/archive/refs/heads/main.tar.gz

Or install locally from source:

    npm install
    npm link          # makes the `wecode` command available globally

Set an API key for your provider (`ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENAI_API_KEY`, or
`OPENROUTER_API_KEY`), or sign in to Claude via `ant auth login` (`brew install anthropics/tap/ant`).
Then, in any project:

    wecode                          # interactive
    wecode --plan                   # plan only, no edits
    wecode -c                       # resume the last session here
    wecode -p "explain this repo"   # one task, answer on stdout
    wecode --allow-edits --allow-shell -p "fix the failing test"   # unattended, sandboxed

Type `@` to add a file, `/` for commands, tab to switch between build and plan, esc to
interrupt. `/sessions` and `/model` open pickers. `/undo` covers file edits, not shell commands.

## Safety

- Edits and most commands ask first. Plan mode cannot edit files.
- Approved commands run in a sandbox (macOS, or Linux with `bubblewrap`): they can write only to the
  project, temporary folders and package caches, and cannot read keys such as `~/.ssh`. Network is on
  unless you turn it off. A command that needs more, such as `git push`, asks to run outside it.
- Language servers and MCP servers are not sandboxed.
- What the agent reads is sent to the model provider you chose.

## Configure

Put instructions for the agent in `AGENTS.md` in your project. Settings go in
`~/.config/wecode/config.json`; the last matching rule wins:

    {
      "model": "claude-opus-5-6",
      "effort": "high",
      "permissions": [
        { "action": "shell", "resource": "npm test", "effect": "allow" },
        { "action": "shell", "resource": "git push*", "effect": "deny" }
      ]
    }

Actions: `read`, `glob`, `grep`, `edit`, `shell`, `webfetch`, `agent`, `todo`, `lsp`, `mcp`, `unsandboxed`, `external_directory`.
A project can set `model`, `effort` and `permissions` in `wecode.json`, but its rules can only
make permissions stricter.

### Other models

Names with a slash choose another provider: `--model ollama/<name>` (local),
`openai/<name>` (`OPENAI_API_KEY`), `gemini/<name>` (`GEMINI_API_KEY`) or
`openrouter/<name>` (`OPENROUTER_API_KEY`). Any service with
an OpenAI-style chat completions API can be added in your own config:

    { "providers": { "work": { "baseURL": "https://llm.example.com/v1", "apiKeyEnv": "WORK_LLM_KEY" } } }

Small local models often fail at tool use; pick one made for coding with tools. Ollama may load a
model with a short context, so start it with, for example, `OLLAMA_CONTEXT_LENGTH=32768`.
`effort` and automatic summarizing of long sessions work with Claude only.

### MCP servers and the sandbox

These go in your own config only, because they can start programs. `$NAME` reads an environment variable:

    {
      "mcp": {
        "files": { "command": "npx", "args": ["-y", "some-mcp-server"], "env": { "TOKEN": "$MY_TOKEN" } },
        "remote": { "url": "https://example.com/mcp", "headers": { "Authorization": "$MCP_AUTH" } }
      },
      "sandbox": { "network": false, "write": ["~/other-folder"] }
    }

MCP tools are called `<server>__<tool>`; allow one with action `mcp`.

### Helper agents

The main agent can hand work to helpers that run side by side. `explore` is built in. Add your
own in `.wecode/agents/<name>.md` (this project) or `~/.config/wecode/agents/<name>.md`:

    ---
    description: Reviews changes for bugs
    tools: read, glob, grep, shell
    ---
    Review the current changes. List problems by severity with file and line.

`tools` defaults to `read, glob, grep`; `model` is optional. Helpers follow the same permission rules.

### Type errors after edits

If a language server is available, errors in an edited file go straight back to the model.
It asks before starting one. TypeScript 7 in the project works as is; `typescript-language-server`,
`pyright-langserver`, `gopls` and `rust-analyzer` are used when they are on your `PATH`.

## Develop

    npm test
    npm run typecheck
    npm start                        # run from source, without building
    npm run build                    # after changes, to update the linked `wecode` command
    npm run eval -- --verify         # check the eval tasks, free
    npm run eval -- --model ID       # score a model on them, uses API credits
