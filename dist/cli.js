#!/usr/bin/env node
import { realpath } from "node:fs/promises";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { Agent, toolsVersion } from "./agent.js";
import { loadAgents } from "./agents.js";
import { loadConfig } from "./config.js";
import { formatCost } from "./cost.js";
import { LanguageServers } from "./lsp.js";
import { attachMentions, projectFiles } from "./mentions.js";
import { connectAll } from "./mcp.js";
import { Models, splitModel } from "./models.js";
import { Permissions } from "./permissions.js";
import { buildSystemPrompt } from "./prompt.js";
import { createSandbox } from "./sandbox.js";
import { Session } from "./session.js";
import { clean } from "./text.js";
import { TOOLS } from "./tools/index.js";
import { ToolContext } from "./tools/tool.js";
import { plainUI } from "./ui/plain.js";
const USAGE = `wecode [options]            start an interactive session
wecode -p "task" [options]  do one task and exit

  -c, --continue     resume the last session in this directory
      --plan         start in plan mode (no edits)
      --model ID     model to use
      --allow-edits  allow project file edits without asking
      --allow-shell  allow shell commands without asking, inside the sandbox only
  -h, --help`;
function explain(e) {
    if (e instanceof Anthropic.AuthenticationError || (e instanceof Error && /authentication method|credentials/i.test(e.message)))
        return "Not signed in to the Claude API. Run `ant auth login`, or set ANTHROPIC_API_KEY.";
    if (e instanceof Anthropic.RateLimitError)
        return 'Rate limited. Wait a moment, then type "continue".';
    if (e instanceof Anthropic.APIConnectionError)
        return "Could not reach the Claude API. Check your connection.";
    if (e instanceof OpenAI.APIConnectionError)
        return "Could not reach the model provider. Is it running, and are you online?";
    return e instanceof Error ? e.message : String(e);
}
async function start(args) {
    const workspace = await realpath(process.cwd());
    const config = await loadConfig(workspace);
    if (args.model)
        config.model = args.model;
    const permissions = new Permissions(config.userRules, config.projectRules);
    if (args.plan)
        permissions.mode = "plan";
    if (args["allow-edits"])
        permissions.grantAll("edit");
    const helpers = await loadAgents(workspace);
    const provider = new Models(config.providers);
    const [mcp, sandbox] = await Promise.all([connectAll(config.mcp, workspace), createSandbox(workspace, config.sandbox)]);
    if (args["allow-shell"]) {
        if (!sandbox) {
            await mcp.close();
            throw new Error("--allow-shell needs a working sandbox, and there is none here.");
        }
        permissions.grantAll("shell");
    }
    const tools = [...TOOLS, ...mcp.tools];
    const version = toolsVersion(tools);
    const problems = [...mcp.problems];
    if (!sandbox && config.sandbox.enabled !== false)
        problems.push("No sandbox is available here, so approved shell commands run with your full user rights.");
    const newSession = async () => {
        const s = Session.create(workspace, await buildSystemPrompt(workspace, { helpers }));
        s.adoptTools(version);
        return s;
    };
    const previous = args.continue ? await Session.latest(workspace) : undefined;
    if (args.continue && !previous)
        throw new Error("There is no saved session for this directory.");
    previous?.adoptTools(version);
    const lsp = new LanguageServers(workspace);
    process.on("exit", () => lsp.stop());
    const ctx = new ToolContext(workspace, (resource) => permissions.check({ action: "read", resource }) === "allow");
    if (sandbox)
        ctx.sandbox = sandbox;
    const session = previous ?? (await newSession());
    const createAgent = (ui) => new Agent({ session, config, provider, permissions, ctx, ui, tools, helpers, lsp });
    /** Runs one turn and reports problems through the UI. */
    const turn = async (agent, ui, prompt, signal) => {
        try {
            const { text, attached } = await attachMentions(prompt, ctx, permissions);
            if (attached.length)
                ui.notice(`Attached: ${attached.join(", ")}`);
            return await agent.send(text, signal, prompt);
        }
        catch (e) {
            ui.notice(signal.aborted ? "Interrupted." : explain(e));
            return false;
        }
    };
    const stop = async () => {
        lsp.stop();
        await mcp.close();
    };
    return { version, problems, sandbox, mcpTools: mcp.tools.length, stop, workspace, config, permissions, helpers, previous, newSession, ctx, provider, createAgent, turn };
}
async function oneShot(app, prompt) {
    const stop = new AbortController();
    process.once("SIGINT", () => stop.abort());
    const ui = plainUI();
    for (const p of app.problems)
        ui.notice(p);
    try {
        return (await app.turn(app.createAgent(ui), ui, prompt, stop.signal)) ? 0 : 1;
    }
    finally {
        await app.stop();
    }
}
async function interactive(app) {
    // Loaded here because one-shot mode does not need it.
    const { render } = await import("ink");
    const { createElement } = await import("react");
    const { App: Screen, COMMANDS } = await import("./ui/app.js");
    const { EMPTY_TOTALS, Store } = await import("./ui/store.js");
    const { config, ctx, permissions, workspace } = app;
    const store = new Store(config.model, permissions.mode);
    const say = (text) => store.push({ kind: "info", text: clean(text) });
    const agent = app.createAgent(store.ui);
    const refreshFiles = async () => store.set({ files: await projectFiles(workspace) });
    const setMode = (mode) => {
        permissions.mode = mode;
        store.set({ mode });
    };
    const showResumed = (s) => {
        const last = s.data.messages.findLast((m) => m.role === "assistant")?.content;
        const text = Array.isArray(last) ? last.flatMap((b) => (b.type === "text" ? b.text : [])).join("\n") : (last ?? "");
        say(`Resumed: ${s.data.title ?? s.data.id}${text ? `\n${text}` : ""}`);
    };
    let running;
    const commands = {
        "/plan": () => setMode("plan"),
        "/build": () => setMode("build"),
        async "/undo"() {
            const { restored, skipped } = await ctx.undo();
            if (restored.length) {
                say(`Reverted: ${restored.join(", ")}`);
                agent.note(`[The user reverted your last edits to: ${restored.join(", ")}]`);
            }
            if (skipped.length)
                say(`Left alone, changed since: ${skipped.join(", ")}`);
            if (!restored.length && !skipped.length)
                say("Nothing to undo.");
        },
        "/clear": () => store.clear(),
        "/cost": () => {
            const t = store.state.totals;
            const cachePct = t.input ? Math.round((t.cached / t.input) * 100) : 0;
            const lines = [
                `Model: ${config.model}`,
                `Total: ${t.input.toLocaleString()} in (${t.cached.toLocaleString()} cached, ${cachePct}%), ${t.output.toLocaleString()} out`,
                ...(t.helpers.input || t.helpers.output ? [`Helpers: ${t.helpers.input.toLocaleString()} in (${t.helpers.cached.toLocaleString()} cached), ${t.helpers.output.toLocaleString()} out`] : []),
                `Estimated cost: ${t.cost !== undefined ? formatCost(t.cost) : "unknown for this model"}`,
            ];
            say(lines.join("\n"));
        },
        async "/new"() {
            agent.reset(await app.newSession());
            store.set({ context: undefined, totals: EMPTY_TOTALS() });
            say("New session.");
        },
        async "/sessions"() {
            const sessions = await Session.list(workspace);
            if (!sessions.length)
                return say("No saved sessions here.");
            const id = await store.choose("Sessions", sessions.map((s) => ({ label: clean(s.title), value: s.id, hint: s.when })));
            const session = id && (await Session.load(workspace, id));
            if (!session)
                return;
            session.adoptTools(app.version);
            agent.reset(session);
            store.set({ context: undefined, totals: EMPTY_TOTALS() });
            showResumed(session);
        },
        async "/model"(argument) {
            const model = argument || (await store.choose("Models", (await app.provider.listModels()).map((id) => ({ label: id, value: id }))));
            if (!model)
                return;
            if (splitModel(model).provider !== splitModel(config.model).provider)
                say(`From now on this conversation, including code in it, goes to ${splitModel(model).provider}.`);
            config.model = model;
            store.set({ model });
        },
        "/agents": () => say([...app.helpers.values()].map((a) => `${a.name}: ${a.description} (${a.tools.join(", ")})`).join("\n")),
        "/help": () => say(`${Object.entries(COMMANDS).map(([c, d]) => `${c.padEnd(10)} ${d}`).join("\n")}\n
tab        switch between build and plan
@          add a file to your message
ctrl+j     new line
esc        interrupt a running task
ctrl+c     interrupt, clear the line, or quit`),
        "/exit": () => exit(),
    };
    const submit = async (line) => {
        store.push({ kind: "user", text: clean(line) });
        const [name = "", argument = ""] = line.split(/\s+/, 2);
        const command = commands[name];
        if (command) {
            try {
                await command(argument);
            }
            catch (e) {
                store.ui.notice(explain(e));
            }
            return;
        }
        if (/^\/\w+$/.test(line))
            return say("Unknown command. Type /help for the list.");
        running = new AbortController();
        store.set({ busySince: Date.now() });
        await app.turn(agent, store.ui, line, running.signal);
        store.flush();
        running = undefined;
        store.set({ busySince: undefined });
        void refreshFiles();
    };
    const features = [app.sandbox ? `shell sandbox on (${app.sandbox.name})` : "no shell sandbox", app.mcpTools && `${app.mcpTools} MCP tools`].filter(Boolean).join(", ");
    say(`we-code in ${workspace}\n${features}\nType /help for commands and keys.`);
    for (const p of app.problems)
        store.ui.notice(p);
    if (app.previous)
        showResumed(app.previous);
    void refreshFiles();
    const screen = render(createElement(Screen, {
        store,
        actions: {
            submit: (text) => void submit(text),
            interrupt: () => running?.abort(),
            toggleMode: () => setMode(permissions.mode === "plan" ? "build" : "plan"),
            exit: () => exit(),
        },
    }), { exitOnCtrlC: false });
    const exit = () => screen.unmount();
    await screen.waitUntilExit();
    await app.stop();
    return 0;
}
async function main() {
    const { values: args } = parseArgs({
        options: {
            print: { type: "string", short: "p" },
            continue: { type: "boolean", short: "c" },
            plan: { type: "boolean" },
            model: { type: "string" },
            "allow-edits": { type: "boolean" },
            "allow-shell": { type: "boolean" },
            help: { type: "boolean", short: "h" },
        },
    });
    if (args.help) {
        console.log(USAGE);
        return 0;
    }
    if (args.print === undefined && !(process.stdin.isTTY && process.stdout.isTTY))
        throw new Error('No terminal. Use: wecode -p "task"');
    const app = await start(args);
    return args.print === undefined ? interactive(app) : oneShot(app, args.print);
}
main().then((code) => { process.exitCode = code; }, (e) => {
    console.error(explain(e));
    process.exitCode = 1;
});
