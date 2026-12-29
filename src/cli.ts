#!/usr/bin/env node
import { realpath } from "node:fs/promises";
import { createInterface, type Interface } from "node:readline/promises";
import { parseArgs, styleText } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { Agent, type UI } from "./agent.ts";
import { loadConfig } from "./config.ts";
import { Permissions } from "./permissions.ts";
import { buildSystemPrompt } from "./prompt.ts";
import { AnthropicProvider } from "./provider.ts";
import { Session } from "./session.ts";
import { ToolContext } from "./tools/tool.ts";

const USAGE = `wecode [options]            start an interactive session
wecode -p "task" [options]  do one task and exit

  -c, --continue     resume the last session in this directory
      --plan         start in plan mode (no edits)
      --model ID     model to use
      --allow-edits  allow project file edits without asking
  -h, --help`;

const COMMANDS = `/plan   explore and plan, edits blocked     /build  make changes
/undo   revert the last turn's file edits   /new    start a new session
/model  show or set the model               /exit   quit
Ctrl+C interrupts a running task.`;

/** Model output and file text must not be able to move the cursor or fake an approval prompt. */
const clean = (s: string) => s.replace(/\r\n/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "\u{fffd}");
const dim = (s: string) => styleText("dim", s);

function terminalUI(rl: Interface | undefined): UI {
  // In one-shot mode only the answer goes to stdout, so it can be piped.
  const log = (s: string) => void (rl ? process.stdout : process.stderr).write(s);
  let open: "text" | "thinking" | undefined;
  const endBlock = () => {
    if (open) (open === "text" ? process.stdout : { write: log }).write("\n");
    open = undefined;
  };
  return {
    delta(d) {
      if (open !== d.type) endBlock();
      open = d.type;
      if (d.type === "text") process.stdout.write(clean(d.text));
      else log(dim(clean(d.text)));
    },
    tool(name, summary) {
      endBlock();
      log(`${styleText("cyan", `• ${name}`)} ${clean(summary).slice(0, 200)}\n`);
    },
    toolResult(text, isError) {
      endBlock();
      const lines = clean(text).split("\n");
      const shown = lines.slice(0, 6).map((l) => `  ${l.slice(0, 160)}`).join("\n");
      const rest = lines.length > 6 ? `\n  … ${lines.length - 6} more lines` : "";
      log((isError ? styleText("red", shown + rest) : dim(shown + rest)) + "\n");
    },
    notice(text) {
      endBlock();
      log(styleText("yellow", clean(text)) + "\n");
    },
    usage(u) {
      endBlock();
      const cached = u.cache_read_input_tokens ?? 0;
      const input = u.input_tokens + cached + (u.cache_creation_input_tokens ?? 0);
      log(dim(`[${input} in (${cached} cached), ${u.output_tokens} out]`) + "\n");
    },
    async approve(req, preview, canAlways, signal) {
      endBlock();
      if (!rl) {
        log(styleText("yellow", `Declined (nobody to ask): ${req.action} ${clean(req.resource)}`) + "\n");
        return "no";
      }
      log(`\n${styleText("yellow", `Allow ${req.action}?`)} ${clean(req.resource)}\n${clean(preview)}\n`);
      const always = req.action === "edit" ? "[a]ll project edits this session" : "[a]lways this exact one this session";
      for (;;) {
        const answer = (await rl.question(`[y]es / [n]o${canAlways ? ` / ${always}` : ""}: `, { signal })).trim().toLowerCase();
        if (answer === "y" || answer === "yes") return "once";
        if (answer === "n" || answer === "no") return "no";
        if (canAlways && answer === "a") return "always";
      }
    },
  };
}

function explain(e: unknown): string {
  if (e instanceof Anthropic.AuthenticationError || (e instanceof Error && /authentication method|credentials/i.test(e.message)))
    return "Not signed in to the Claude API. Run `ant auth login`, or set ANTHROPIC_API_KEY.";
  if (e instanceof Anthropic.RateLimitError) return "Rate limited. Wait a moment, then type \"continue\".";
  if (e instanceof Anthropic.APIConnectionError) return "Could not reach the Claude API. Check your connection.";
  return e instanceof Error ? e.message : String(e);
}

async function main(): Promise<number> {
  const { values: args } = parseArgs({
    options: {
      print: { type: "string", short: "p" },
      continue: { type: "boolean", short: "c" },
      plan: { type: "boolean" },
      model: { type: "string" },
      "allow-edits": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (args.help) {
    console.log(`${USAGE}\n\nIn a session:\n${COMMANDS}`);
    return 0;
  }
  const oneShot = args.print !== undefined;
  if (!oneShot && !process.stdin.isTTY) throw new Error('No terminal. Use: wecode -p "task"');

  const workspace = await realpath(process.cwd());
  const config = await loadConfig(workspace);
  if (args.model) config.model = args.model;
  const permissions = new Permissions(config.userRules, config.projectRules);
  if (args.plan) permissions.mode = "plan";
  if (args["allow-edits"]) permissions.grant({ action: "edit", resource: "*" });

  const previous = args.continue ? await Session.latest(workspace) : undefined;
  if (args.continue && !previous) throw new Error("There is no saved session for this directory.");
  const session = previous ?? Session.create(workspace, await buildSystemPrompt(workspace));

  const rl = oneShot ? undefined : createInterface({ input: process.stdin, output: process.stdout });
  const ui = terminalUI(rl);
  const ctx = new ToolContext(workspace, (resource) => permissions.check({ action: "read", resource }) === "allow");
  const agent = new Agent({ session, config, provider: new AnthropicProvider(), permissions, ctx, ui });

  let running: AbortController | undefined;
  const turn = async (prompt: string): Promise<boolean> => {
    running = new AbortController();
    try {
      return await agent.send(prompt, running.signal);
    } catch (e) {
      ui.notice(running.signal.aborted ? "Interrupted." : explain(e));
      return false;
    } finally {
      running = undefined;
    }
  };

  if (!rl) {
    process.once("SIGINT", () => running?.abort());
    return (await turn(args.print!)) ? 0 : 1;
  }

  rl.on("SIGINT", () => (running ? running.abort() : rl.close()));
  rl.on("close", () => {
    running?.abort();
    console.log();
    process.exit(0);
  });
  console.log(`${styleText("bold", "we-code")} ${config.model} in ${workspace}\n${COMMANDS}`);
  if (previous) console.log(dim(`Resumed a session with ${previous.data.messages.length} messages.`));

  for (;;) {
    const line = (await rl.question(`\n${permissions.mode}> `)).trim();
    if (!line) continue;
    const [command, argument] = line.split(/\s+/, 2);
    switch (command) {
      case "/plan":
      case "/build":
        permissions.mode = command === "/plan" ? "plan" : "build";
        break;
      case "/undo": {
        const { restored, skipped } = await ctx.undo();
        if (restored.length) {
          console.log(`Reverted: ${restored.join(", ")}`);
          agent.note(`[The user reverted your last edits to: ${restored.join(", ")}]`);
        }
        if (skipped.length) console.log(`Left alone, changed since: ${skipped.join(", ")}`);
        if (!restored.length && !skipped.length) console.log("Nothing to undo.");
        break;
      }
      case "/new":
        agent.reset(Session.create(workspace, await buildSystemPrompt(workspace)));
        console.log("New session.");
        break;
      case "/model":
        if (argument) config.model = argument;
        console.log(config.model);
        break;
      case "/help":
        console.log(COMMANDS);
        break;
      case "/exit":
        rl.close();
        return 0;
      default:
        if (/^\/\w+$/.test(line)) console.log(`Unknown command.\n${COMMANDS}`);
        else await turn(line);
    }
  }
}

main().then(
  (code) => { process.exitCode = code; },
  (e) => {
    console.error(explain(e));
    process.exitCode = 1;
  },
);
