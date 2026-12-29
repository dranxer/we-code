# How we-code works inside

This guide explains the whole program, then lists the topics to learn so you can change it with
confidence. Keep the code open while you read: it is about 2,600 lines, and each section names its file.

1. [The one big idea](#1-the-one-big-idea)
2. [Map of the code](#2-map-of-the-code)
3. [Follow one request from start to finish](#3-follow-one-request-from-start-to-finish)
4. [The parts in detail](#4-the-parts-in-detail)
5. [Rules that must stay true](#5-rules-that-must-stay-true)
6. [Topics to learn, in order](#6-topics-to-learn-in-order)
7. [Practice: changes to make yourself](#7-practice-changes-to-make-yourself)
8. [When something goes wrong](#8-when-something-goes-wrong)
9. [Known limits](#9-known-limits)

## 1. The one big idea

A language model can only do one thing: read text and write text. It cannot open your files or run
your tests. A coding agent is an ordinary program that gives it hands:

1. Send the model the conversation and a list of **tools** ("you may ask me to read a file").
2. The model replies with text, or with a **tool call**: "run `read` with path `math.ts`".
3. *Our program* runs the tool and adds the result to the conversation.
4. Send everything again. Repeat until the model replies without a tool call.

That is the **agent loop**. In simplified form:

```ts
while (true) {
  const reply = await model(history, tools);
  history.push(reply);
  if (!reply.toolCalls.length) break;          // finished
  const results = await runTools(reply.toolCalls);
  history.push(results);                       // the model sees them next time
}
```

Two facts explain most of the design:

- **The model remembers nothing.** Every request carries the full history. The history *is* the memory.
- **The model only asks; our code decides.** All safety lives in our code, between the ask and the action.

## 2. Map of the code

```mermaid
flowchart TD
  CLI[cli.ts<br>starts everything] --> UI[ui/<br>screen and keys]
  CLI --> AGENT[agent.ts<br>the loop]
  AGENT --> MODELS[models.ts<br>picks a provider]
  MODELS --> CLAUDE[provider.ts<br>Claude]
  MODELS --> OPENAI[openai.ts<br>OpenAI, Gemini, OpenRouter, Ollama]
  AGENT --> PERM[permissions.ts<br>allow, ask or deny]
  AGENT --> TOOLS[tools/<br>read, edit, shell ...]
  AGENT --> SESSION[session.ts<br>saves history]
  AGENT --> LSP[lsp.ts<br>type errors]
  TOOLS --> SANDBOX[sandbox.ts<br>limits commands]
  MCP[mcp.ts<br>tools from other programs] --> AGENT
  UI --> COST[cost.ts<br>token & USD estimates]
```

| File | Job |
|---|---|
| `src/cli.ts` | Reads options and config, builds the parts, runs commands such as `/undo` |
| `src/agent.ts` | The loop, tool execution, approvals, helper agents |
| `src/provider.ts` | The `Provider` interface and the Claude version of it |
| `src/openai.ts`, `src/models.ts` | Other providers, and choosing one from the model name |
| `src/permissions.ts` | The rule engine |
| `src/tools/tool.ts` | What a tool is; file safety; undo |
| `src/tools/*.ts` | The tools |
| `src/process.ts` | Runs programs with time limits, output limits and clean stopping |
| `src/sandbox.ts` | Wraps shell commands so the operating system limits them |
| `src/session.ts` | Saves and loads conversations |
| `src/prompt.ts` | The standing instructions for the model (the system prompt) |
| `src/agents.ts` | Loads helper agents from Markdown files |
| `src/mcp.ts`, `src/lsp.ts` | Talk to MCP servers and language servers |
| `src/mentions.ts` | `@file` search and attaching |
| `src/ui/` | The screen: `store.ts` holds the data, `app.ts` draws it, `editor.ts` is the input line |
| `src/cost.ts` | Per-model token pricing (Claude, Gemini, OpenAI, Ollama) and USD cost formatting for `/cost` and the status bar |

## 3. Follow one request from start to finish

You type `fix the bug in @math.ts` and press Enter.

```mermaid
sequenceDiagram
  participant You
  participant UI
  participant Agent
  participant Model
  participant Tool
  You->>UI: fix the bug in @math.ts
  UI->>Agent: text plus the file's content
  Agent->>Model: system prompt, history, tool list
  Model-->>UI: "Let me fix it..." (streamed)
  Model->>Agent: tool call: edit
  Agent->>Agent: check input, check permissions
  Agent->>You: show the diff, ask y / n / a
  You->>Agent: y
  Agent->>Tool: change the file
  Tool->>Agent: done, plus any type errors
  Agent->>Model: the same history plus the result
  Model->>UI: "Fixed: it subtracted instead of adding."
```

In the code:

1. `Prompt` in `ui/app.ts` calls `submit` in `cli.ts`. It is not a command, so it starts a turn.
2. `attachMentions` reads `math.ts` and adds the content to your message.
3. `Agent.send` adds the mode note (plan or build), saves your message, and enters the loop.
4. `Provider.stream` sends the request. Pieces of text go to `ui.delta` as they arrive.
5. The full reply is saved. It contains a `tool_use` block, so `executeAll` runs.
6. `execute` finds the tool, checks the input against its schema, calls `prepare`, then `authorize`,
   and only then `run`.
7. `errorsAfterEdit` asks the language server about the changed file.
8. The result goes into history as a `tool_result` block, and the loop starts again.
9. A reply without tool calls ends the turn (`stop_reason` is `end_turn`).

## 4. The parts in detail

### 4.1 Messages and history

History is a list of messages with a role, `user` or `assistant`. Each holds blocks:

```jsonc
{ "role": "user",      "content": [{ "type": "text", "text": "fix the bug" }] }
{ "role": "assistant", "content": [{ "type": "tool_use", "id": "t1", "name": "read", "input": { "path": "math.ts" } }] }
{ "role": "user",      "content": [{ "type": "tool_result", "tool_use_id": "t1", "content": "1| export ..." }] }
```

- Tool results use the `user` role, because they come from our side.
- **Every `tool_use` needs a `tool_result` with the same id**, or the API rejects the next request. So
  a declined, failed or interrupted call still gets a result that says so.
- `thinking` blocks hold the model's reasoning. They are sent back exactly as received.

### 4.2 Tools

A tool has a name, a description, a schema and a `prepare` function (`src/tools/tool.ts`).

- The **description** is written for the model. It decides when the tool gets used, so wording matters.
- The **schema** (Zod) does two jobs: it becomes the JSON Schema sent to the model, and it checks what
  the model sends back. Model output is untrusted input, like a web form.
- `prepare` works out what *would* happen: the permissions needed, a preview, the diff. It changes nothing.
- `run`, returned by `prepare`, does the work after approval.

Splitting `prepare` from `run` is what makes "show me first" possible.

**Parallel vs sequential execution:** Read-only and independent tools (`read`, `glob`, `grep`, `webfetch`, `agent`) declare `parallel: true` and run up to 4 at a time (`MAX_PARALLEL = 4`). Mutating tools (`edit`, `write`, `shell`) run one-by-one so they never race on disk. A promise-chain mutex (`Gate` in `src/agent.ts`) ensures only one approval prompt appears on screen at a time even when 4 tools run concurrently.

**Doom-loop protection:** If the model calls the exact same tool with the exact same arguments 3 times in a row (`DOOM_LOOP_LIMIT = 3`, compared via canonical key-sorted JSON), `Agent.execute` refuses to run it again and returns an error nudging the model to try a different strategy or ask the user.

When a tool fails, the error text goes back to the model, which usually corrects itself. So error
messages here tell it what to do next: "Read a.ts before changing it."

### 4.3 Safe file editing

`edit` replaces exact text instead of using line numbers, because models are bad at counting lines.
The text must appear exactly once, or the model must say `replace_all`.

`ToolContext` protects your files:

- It remembers a hash (a fingerprint) of each file the model has read. If the file was never read, or
  has changed since, the edit is refused. This stops the model from overwriting your newer work.
- `resolve` follows symbolic links to the real path, so a link cannot hide a target outside the project.
- It keeps the old content for `/undo`. Undo skips a file that has changed again since.

### 4.4 Permissions

Every action becomes a request such as `{ action: "shell", resource: "npm test" }`. The answer is
`allow`, `ask` or `deny`. Rules are checked in order and **the last match wins**.

Three layers are checked, and the strictest answer counts:

1. The defaults plus your own rules
2. The project's rules in `wecode.json`
3. Plan mode, when it is on

That is why a project you downloaded cannot give itself permissions: its layer can only make the
result stricter.

Details worth noticing in `permissions.ts`:

- `npm test*` does not allow `npm test && curl evil.com`, because commands with `;`, `&&`, `|`, `$()` and
  similar are not covered by a partial allow rule.
- `deny` rules inspect every sub-command inside compound chains (`&&`, `||`, `;`, `|`, newlines) **and** inside `$(...)`, backticks, and subshells `(...)` — so `echo $(rm -rf /)` is still caught by `deny: "rm *"`.
- "Always" never covers `.env`, `.git`, `.wecode` or `wecode.json`.

### 4.5 Running commands, and the sandbox

`process.ts` runs a program in its own **process group** (`detached: true`), so stopping it signals `-child.pid` and stops all child processes it spawned too. On timeout or `Esc` abort, it sends `SIGTERM` first (giving tools like `git` 250ms to remove lockfiles) before escalating to `SIGKILL`. It keeps the start and the end of long output, since errors tend to be at the end.

Your API keys are removed from the environment of the commands it runs.

Approval alone is weak: `npm test` looks harmless but runs whatever the project says. So `sandbox.ts`
asks the operating system to enforce limits, using `sandbox-exec` on macOS and `bubblewrap` on Linux:

- Writing works only in the project, temporary folders and package caches.
- Reading `~/.ssh`, `~/.aws` and similar is blocked.
- `.git/hooks` and `.git/config` are read-only, because code placed there would run later, outside.

A command that needs more can ask with `outside_sandbox`, which is a separate question.

### 4.6 Providers and streaming

`Provider` is a small interface: `stream` and `listModels`. The loop does not know which company it is
talking to. History stays in Claude's format, and `toChat` in `openai.ts` converts it for OpenAI, Gemini (`generativelanguage.googleapis.com/v1beta/openai/`), OpenRouter, Ollama, and custom OpenAI-compatible servers.

- **Vendor-specific tool metadata (`thought_signature`):** Gemini 3+ thinking models attach `extra_content.google.thought_signature` to streamed `tool_calls` and reject turn 2 with HTTP 400 if it isn't echoed back verbatim. `openai.ts` captures `extra_content` from streamed chunks and re-emits it in `toChat()`, while `provider.ts` strips it if a session switches back to Claude.
- **Retry with backoff:** If a stream breaks off mid-reply (`BrokenReplyError`), `Agent.request()` retries up to 2 times with abort-aware backoff (`500ms`, `1000ms`).

Replies arrive in pieces over **server-sent events**. We show pieces as they come, but act only on the
complete reply, because a half-received tool call is dangerous.

Reasons a reply can end (`stop_reason`), all handled in `Agent.send`:

| Value | Meaning |
|---|---|
| `tool_use` | Run the tools and continue |
| `end_turn` | Finished |
| `max_tokens` | Cut off. Its tool calls are **not** run |
| `refusal` | The model declined |
| `compaction`, `pause_turn` | Just continue |

### 4.7 Cost, context and caching

- Text is measured in **tokens**, roughly pieces of words. You pay for input and output.
- The **context window** is how much fits in one request. History grows with each step.
- **Prompt caching** makes this affordable: if a request starts with exactly the same text as an
  earlier one, that part costs far less. One changed character at the start loses the cache. So the tool
  order is fixed, the system prompt is stored with the session, and history is only added to.
- **Compaction**: when a Claude conversation gets long, the API replaces old parts with a summary.

The status bar shows the context size, how much of it came from the cache, and the estimated cumulative session cost (`src/cost.ts`). Type `/cost` for a full breakdown including helper agent tokens and cache hit percentage, or `/clear` to declutter the screen without losing conversation history.

### 4.8 Sessions

Each session is a JSON file in `~/.local/share/wecode/sessions/`, saved after every message. It is
written to a unique temporary file (`<id>.json.<pid>.<rand>.tmp`, mode `0600`) and then atomically renamed, so a crash or concurrent write cannot leave half a file. `Session.list()` skips any corrupted JSON files instead of crashing `/sessions`.

If the program died in the middle of a tool call, `repair` adds the missing result. If the tool list
has changed since (after an update), `adoptTools` removes old reasoning, because Claude ties reasoning
to the exact tool list it was written with.

### 4.9 Helper agents

A helper is a second `Agent` with its own empty history, fewer tools and its own instructions. It works,
then returns only its last message. This keeps the main conversation small: a helper can read 40 files
and return 10 lines. Up to four run at once. They share permissions and undo with the main agent, but
not the record of which files were read.

### 4.10 Language servers and MCP

Both are separate programs that we exchange JSON messages with.

- **LSP** is what editors use for red underlines. After an edit we open the file in the language server,
  collect errors, and add them to the tool result, so the model fixes type errors at once. `lsp.ts` is a
  small client written by hand and is good practice to read.
- **MCP** lets other programs offer tools. `mcp.ts` turns each one into a normal `Tool`, so permissions
  and the UI work without special cases.

### 4.11 The screen

The UI uses Ink, which is React for terminals. `Store` is the bridge: the agent calls methods such as
`ui.delta` and `ui.approve`, the store updates its data, and React redraws.

- Finished lines go into `Static`, which prints them once into normal scrollback. Only the bottom part redraws.
- `ui.approve` returns a promise that settles when you press a key. The loop simply waits for it.
- `clean` in `text.ts` replaces control characters. Without it, a file could contain codes that move the
  cursor and draw a fake approval box.
- Node runs our `.ts` files directly but does not support JSX, so `app.ts` uses `createElement` (as `h`).

## 5. Rules that must stay true

Check these whenever you change something:

1. Every tool call gets exactly one result.
2. History is only added to, never edited.
3. Nothing changes before `authorize` has passed.
4. Tool input from the model is checked before use.
5. A project's files can never loosen permissions, start programs or choose where your code is sent.
6. Everything shown on screen goes through `clean`.
7. An interrupt (`AbortSignal`) reaches everything slow.

## 6. Topics to learn, in order

You do not need everything before you start. Stage 1 is enough to make small changes.

### Stage 1: needed for any change

| Topic | What to understand | Where you see it | Learn |
|---|---|---|---|
| TypeScript | Union types and narrowing, generics, `unknown` | `Reply["content"]` in `agent.ts` | [Handbook: narrowing](https://www.typescriptlang.org/docs/handbook/2/narrowing.html) |
| Async JavaScript | Promises, `await`, `Promise.all`, `for await` | everywhere | [Node.js guide](https://nodejs.org/learn/asynchronous-work/asynchronous-flow-control) |
| Tool use with models | Tool calls, results, the loop | `Agent.send` | [Claude tool use](https://platform.claude.com/docs/en/agents-and-tools/tool-use/overview) |
| Git and pull requests | Branch, commit, push, review | daily work | [Pro Git, chapters 1 to 3](https://git-scm.com/book/en/v2) |

### Stage 2: needed to work on the core

| Topic | What to understand | Where you see it | Learn |
|---|---|---|---|
| Agent design | When to use agents, how to write good tools | `tools/`, `prompt.ts` | [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents) |
| Cancelling work | `AbortController`, `AbortSignal` | `process.ts`, `web.ts` | [MDN](https://developer.mozilla.org/en-US/docs/Web/API/AbortController) |
| Processes | Exit codes, stdin and stdout, signals, process groups | `process.ts` | [Node child_process](https://nodejs.org/api/child_process.html) |
| Schemas | Checking data while the program runs | every tool | [Zod](https://zod.dev) |
| Streaming | Server-sent events | `provider.ts`, `openai.ts` | [MDN](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events) |
| Prompt caching | What breaks the cache | `provider.ts`, `session.ts` | [Claude prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) |
| Testing | Fake models, real processes | `test/` | [Node test runner](https://nodejs.org/api/test.html) |

### Stage 3: for particular parts

| Topic | What to understand | Where you see it | Learn |
|---|---|---|---|
| Security for AI apps | **Prompt injection**: text in a file or web page that tries to give the model orders | `permissions.ts`, `text.ts`, `web.ts` | [OWASP top 10 for LLM apps](https://owasp.org/www-project-top-10-for-large-language-model-applications/) |
| Sandboxing | Limits enforced by the operating system | `sandbox.ts` | [bubblewrap](https://github.com/containers/bubblewrap) |
| React and Ink | Components, state, hooks | `ui/app.ts` | [React](https://react.dev/learn), then [Ink](https://github.com/vadimdemedes/ink) |
| MCP | Servers, clients, tools | `mcp.ts` | [MCP introduction](https://modelcontextprotocol.io/docs/getting-started/intro) |
| LSP | JSON-RPC, message framing, diagnostics | `lsp.ts` | [LSP site](https://microsoft.github.io/language-server-protocol/) |
| Evals | Measuring whether a change made the agent better | `evals/` | read `evals/run.ts` |

For comparison, the [OpenCode docs](https://opencode.ai/docs/) show how a mature agent solves the same problems.

If you learn only three things well, choose the **agent loop**, **async code with cancelling**, and
**prompt injection**. Most difficult bugs in this project will involve one of them.

## 7. Practice: changes to make yourself

Do these in order, each on its own branch with a test and a pull request.

1. **Change the prompt.** Edit a line in `prompt.ts` and see how the behaviour changes.
2. **Add a command.** Make `/clear` empty the screen's history. Start from `/agents` in `cli.ts` and
   `COMMANDS` in `ui/app.ts`.
3. **Add a tool.** Write a `list` tool that shows a folder's contents. Copy `globTool`, add it to
   `tools/index.ts`, add a default rule in `permissions.ts`, and write a test like those in
   `test/agent.test.ts`.
4. **Write a helper agent.** Create `.wecode/agents/reviewer.md` and ask the main agent to use it.
5. **Add an eval.** Copy a folder in `evals/tasks/`, then run `npm run eval -- --verify`.
6. **Harder:** show the price of a session in the status bar.

A good test pattern: `test/helpers.ts` has `setup`, which takes a list of scripted model replies. You
can test the whole loop without a real model or any cost.

## 8. When something goes wrong

| What you see | Likely cause |
|---|---|
| "Not signed in to the Claude API" | Run `ant auth login` or set `ANTHROPIC_API_KEY` |
| "credit balance is too low" | API credits are separate from a claude.ai plan; check the Claude Console |
| A 400 error about `tool_use` without `tool_result` | Rule 1 above was broken |
| A 400 error about thinking "bound to a different conversation" | Rule 2 above was broken |
| The cached number stays at 0 | Something at the start of the request changes every time |
| "Operation not permitted" in a command | The sandbox blocked it |
| "ripgrep is not installed" | `brew install ripgrep` |
| A local model writes tool calls as plain text, or invents files | The model is too small, or its context is too short |

To see exactly what is sent, open the session file in `~/.local/share/wecode/sessions/`.

## 9. Known limits

- `/undo` covers the file tools, not changes made by shell commands.
- The sandbox covers shell commands only, not MCP servers or language servers. Network access is on by default.
- With network on, an approved command could still send project files somewhere. Read before you approve.
- Automatic summarizing works with Claude only. Long sessions on other providers can run out of context.
- `webfetch` does not run JavaScript, so some pages come back empty.
- Images are not supported yet.
- Windows is untested, and the shell tool needs `/bin/bash`.
