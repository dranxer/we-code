import { spawn } from "node:child_process";

/** Programs we start never need the API credentials. */
const hidden = new Set<string>();
export const hideFromPrograms = (name: string) => void hidden.add(name);
export const childEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("ANTHROPIC_") && !hidden.has(k)));

export interface RunResult { code: number | null; output: string; timedOut: boolean; truncated: boolean }

/** Runs a program in its own process group so a timeout or interrupt also stops its children. */
export function run(
  file: string,
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs?: number; maxChars?: number },
): Promise<RunResult> {
  const max = opts.maxChars ?? 30_000;
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) return reject(opts.signal.reason);
    const child = spawn(file, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let head = "";
    let tail = "";
    let total = 0;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    const signalGroup = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
      } catch { /* already gone */ }
    };
    const kill = () => signalGroup("SIGKILL");
    /** Ask politely with SIGTERM so tools (e.g. git) can remove lockfiles, then escalate to SIGKILL. */
    const terminate = () => {
      signalGroup("SIGTERM");
      killTimer ??= setTimeout(kill, 250).unref();
    };
    const onData = (text: string) => {
      total += text.length;
      const room = max / 2 - head.length;
      if (room > 0) {
        head += text.slice(0, room);
        text = text.slice(room);
      }
      tail = (tail + text).slice(-max / 2);
    };
    child.stdout.setEncoding("utf8").on("data", onData);
    child.stderr.setEncoding("utf8").on("data", onData);
    const timer = opts.timeoutMs ? setTimeout(() => { timedOut = true; terminate(); }, opts.timeoutMs) : undefined;
    opts.signal?.addEventListener("abort", terminate, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", terminate);
    };
    child.on("error", (e) => { cleanup(); reject(e); });
    // A background child can hold the pipes open; stop it when the main process ends.
    child.on("exit", kill);
    child.on("close", (code) => {
      cleanup();
      if (opts.signal?.aborted) return reject(opts.signal.reason);
      const truncated = total > max;
      const output = truncated ? `${head}\n\n[... ${total - max} characters omitted ...]\n\n${tail}` : head + tail;
      resolve({ code, output, timedOut, truncated });
    });
  });
}
