# we-code

A terminal AI coding agent inspired by OpenCode.

## Start

Needs Node 24 or later and [ripgrep](https://github.com/BurntSushi/ripgrep).

    npm install
    npm link          # makes the `wecode` command available

Sign in to the Claude API with `ant auth login`
(`brew install anthropics/tap/ant`), or set `ANTHROPIC_API_KEY`. Then, in any project:

    wecode                          # interactive
    wecode --plan                   # plan only, no edits
    wecode -c                       # resume the last session here
    wecode -p "explain this repo"   # one task, answer on stdout

Type `@` to add a file, `/` for commands, tab to switch between build and plan, esc to
interrupt. `/sessions` and `/model` open pickers. `/undo` covers file edits, not shell commands.
Approved shell commands run with your full user rights; there is no sandbox yet.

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

Actions: `read`, `glob`, `grep`, `edit`, `shell`, `webfetch`, `agent`, `todo`, `lsp`, `external_directory`. A project can have
the same settings in `wecode.json`, but its rules can only make permissions stricter.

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
