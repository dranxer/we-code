# we-code

A terminal AI coding agent inspired by OpenCode. The roadmap is in [PLAN.md](PLAN.md).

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

Type `/help` in a session for commands. `/undo` covers file edits, not shell commands.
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

Actions: `read`, `glob`, `grep`, `edit`, `shell`, `external_directory`. A project can have
the same settings in `wecode.json`, but its rules can only make permissions stricter.

## Develop

    npm test
    npm run typecheck
