/**
 * Gives the agent small coding tasks and checks the result with tests it cannot see.
 *
 *   npm run eval -- --verify                 check the tasks themselves, without a model (free)
 *   npm run eval -- --model ID [--runs 3]    run a model; this uses your API credits
 *   npm run eval -- --task fix-bug           only this task
 */
import { spawn } from "node:child_process";
import { cp, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { childEnv, run } from "../src/process.ts";
import { createSandbox } from "../src/sandbox.ts";

const { values: args } = parseArgs({
  options: { model: { type: "string" }, runs: { type: "string", default: "1" }, task: { type: "string" }, verify: { type: "boolean" } },
});
const TASKS = path.join(import.meta.dirname, "tasks");
const CLI = path.join(import.meta.dirname, "../src/cli.ts");

async function workspaceFor(task: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), `wecode-eval-${task}-`)));
  await cp(path.join(TASKS, task, "files"), dir, { recursive: true });
  return dir;
}

/** Adds the hidden tests and runs them in the sandbox, since they execute code the model wrote. */
async function passes(task: string, dir: string): Promise<boolean> {
  await cp(path.join(TASKS, task, "check"), dir, { recursive: true, force: true });
  const command = "node --test hidden.test.js";
  const sandbox = await createSandbox(dir, { network: false });
  const [file, argv] = sandbox?.wrap(command) ?? ["/bin/bash", ["-c", command]];
  return (await run(file, argv, { cwd: dir, env: childEnv(), timeoutMs: 60_000 })).code === 0;
}

function agent(dir: string, prompt: string): Promise<{ code: number | null; log: string }> {
  return new Promise((resolve, reject) => {
    const argv = [CLI, "--allow-edits", "--allow-shell", ...(args.model ? ["--model", args.model] : []), "-p", prompt];
    const child = spawn(process.execPath, argv, { cwd: dir, stdio: ["ignore", "pipe", "pipe"], timeout: 15 * 60_000 });
    let log = "";
    child.stdout.on("data", (d) => (log += d));
    child.stderr.on("data", (d) => (log += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, log }));
  });
}

const tasks = (await readdir(TASKS)).filter((t) => !args.task || t === args.task).sort();
if (!tasks.length) throw new Error(`No task called ${args.task}`);
let failed = 0;

if (args.verify) {
  for (const task of tasks) {
    const before = await workspaceFor(task);
    const after = await workspaceFor(task);
    await cp(path.join(TASKS, task, "solution"), after, { recursive: true, force: true });
    const good = !(await passes(task, before)) && (await passes(task, after));
    if (!good) failed++;
    console.log(`${good ? "ok  " : "BAD "} ${task}: must fail untouched and pass with the solution`);
    await Promise.all([before, after].map((d) => rm(d, { recursive: true, force: true })));
  }
} else {
  const runs = Number(args.runs);
  let passed = 0;
  for (const task of tasks) {
    const prompt = await readFile(path.join(TASKS, task, "prompt.md"), "utf8");
    for (let i = 1; i <= runs; i++) {
      const dir = await workspaceFor(task);
      const start = Date.now();
      const { code, log } = await agent(dir, prompt.trim());
      const ok = await passes(task, dir);
      if (ok) passed++;
      console.log(`${ok ? "pass" : "FAIL"}  ${task} #${i}  ${Math.round((Date.now() - start) / 1000)}s${ok ? "" : `  (exit ${code}, files kept in ${dir})\n${log.trim().split("\n").slice(-5).map((l) => `      ${l}`).join("\n")}`}`);
      if (ok) await rm(dir, { recursive: true, force: true });
    }
  }
  console.log(`\n${passed} of ${tasks.length * runs} passed with ${args.model ?? "the default model"}`);
}
process.exitCode = failed ? 1 : 0;
