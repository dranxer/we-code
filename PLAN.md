# we-code: plan

A terminal AI coding agent inspired by OpenCode. You describe a change; it reads the
repo, proposes edits, asks before risky actions, runs commands, and iterates.

## Decisions

| Topic | Choice | Why |
|---|---|---|
| Runtime | Node 26, TypeScript run directly | No build step. Unlike Bun, Node doesn't auto-load `.env` or `bunfig.toml` from the repo you open, which a hostile repo could abuse |
| Model | Claude via `@anthropic-ai/sdk`, behind a `Provider` interface | One provider done well first; others plug in later |
| Loop | Hand-written, on your machine | Needed for approvals, interrupts and undo |
| UI | Line-based terminal first, full-screen TUI later | The agent core is the hard part; the UI only consumes events |
| Permissions | OpenCode-style `action / resource / effect` rules, last match wins | Simple and proven |

## Architecture

    cli.ts (UI, commands) -> agent.ts (loop) -> provider.ts (Claude streaming)
                                  |-> permissions.ts (allow / ask / deny)
                                  |-> tools/ (read, write, edit, glob, grep, shell)
                                  |-> session.ts (save, resume)

The loop: send history -> stream reply -> check permission for each tool call ->
run it -> append results -> repeat until the model stops asking for tools.

## Safety rules

1. Edits and most shell commands ask first. Plan mode can never edit through the tools.
2. Paths are resolved through symlinks; leaving the project asks separately.
3. A project's `wecode.json` can only tighten permissions, never loosen them.
4. `.env`, `.git` and `wecode.json` are never covered by "always allow".
5. API credentials are removed from the environment of shell commands.
6. Approved shell commands run with your full user rights. There is no sandbox yet (phase 4).

## Phases

- [x] **1. Working agent**: loop, six tools, permissions, build/plan modes, streaming,
      interrupt, save/resume, file undo, `AGENTS.md`, one-shot mode, tests
- [ ] **2. Smarter agent**: explore subagent, custom agents in `.wecode/agents/*.md`,
      todo list, web fetch, type errors fed back after edits (LSP)
- [ ] **3. Better UI**: full-screen TUI, coloured diffs, model and session pickers, `@file`
- [ ] **4. Openness and isolation**: more providers (OpenAI, local models), MCP servers,
      command sandbox
- [ ] **5. Release**: evals on real tasks, compiled npm package, docs, CI

Each phase is done when its features have tests and we have used them on this repo.
