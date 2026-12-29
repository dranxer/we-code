import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { childEnv } from "./process.ts";

interface Diagnostic { range: { start: { line: number; character: number } }; severity?: number; message: string }
interface ServerDef { name: string; command: string; args: string[] }

const LANGUAGES: Record<string, string> = {
  ".ts": "typescript", ".mts": "typescript", ".cts": "typescript", ".tsx": "typescriptreact",
  ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascriptreact",
  ".py": "python", ".go": "go", ".rs": "rust",
};
const ON_PATH: Record<string, [string, ...string[]]> = {
  typescript: ["typescript-language-server", "--stdio"],
  python: ["pyright-langserver", "--stdio"],
  go: ["gopls"],
  rust: ["rust-analyzer"],
};

function findServer(language: string, workspace: string): ServerDef | undefined {
  if (/^(type|java)script/.test(language)) {
    // From version 7, TypeScript includes its own language server.
    const dir = path.join(workspace, "node_modules/typescript");
    try {
      const { version } = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as { version: string };
      const tsc = path.join(dir, "lib/tsc.js");
      if (Number.parseInt(version) >= 7 && existsSync(tsc)) return { name: "typescript", command: process.execPath, args: [tsc, "--lsp", "--stdio"] };
    } catch { /* not installed here */ }
    language = "typescript";
  }
  const [program, ...args] = ON_PATH[language]!;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const command = path.join(dir, program);
    if (path.isAbsolute(dir) && existsSync(command)) return { name: program, command, args };
  }
  return undefined;
}

/** A minimal Language Server Protocol client: open a file, get its errors, close it. */
class Client {
  private child: ChildProcessWithoutNullStreams;
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private pending = new Map<number, { resolve(v: any): void; reject(e: Error): void }>();
  private onPublish: ((uri: string, items: Diagnostic[]) => void) | undefined;
  private pull = false;
  private failure: Error | undefined;
  readonly ready: Promise<void>;

  constructor(def: ServerDef, workspace: string) {
    this.child = spawn(def.command, def.args, { cwd: workspace, env: childEnv(), detached: true, stdio: "pipe" });
    const fail = (why: string) => {
      this.failure ??= new Error(why);
      for (const p of this.pending.values()) p.reject(this.failure);
      this.pending.clear();
    };
    this.child.on("error", (e) => fail(e.message));
    this.child.on("exit", (code) => fail(`${def.name} exited with code ${code}`));
    this.child.stdin.on("error", (e) => fail(e.message));
    this.child.stderr.resume();
    this.child.stdout.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      try {
        this.drain();
      } catch (e) {
        fail(`${def.name} sent an unreadable message: ${(e as Error).message}`);
        this.stop();
      }
    });
    const rootUri = pathToFileURL(workspace).href;
    this.ready = this.request("initialize", {
      processId: process.pid,
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: path.basename(workspace) }],
      capabilities: {
        textDocument: { synchronization: {}, publishDiagnostics: {}, diagnostic: {} },
        workspace: { configuration: true, workspaceFolders: true },
      },
    }, 20_000).then((r: { capabilities?: { diagnosticProvider?: unknown } }) => {
      this.pull = Boolean(r.capabilities?.diagnosticProvider);
      this.notify("initialized", {});
    });
    this.ready.catch(() => {});
  }

  private drain(): void {
    for (;;) {
      const split = this.buffer.indexOf("\r\n\r\n");
      if (split < 0) return;
      const length = Number(/content-length: *(\d+)/i.exec(this.buffer.toString("ascii", 0, split))?.[1]);
      if (!Number.isInteger(length)) throw new Error("no length");
      const end = split + 4 + length;
      if (this.buffer.length < end) return;
      const message = JSON.parse(this.buffer.toString("utf8", split + 4, end));
      this.buffer = this.buffer.subarray(end);
      this.receive(message);
    }
  }

  private receive(m: { id?: number | string; method?: string; params?: any; result?: unknown; error?: { message: string } }): void {
    if (m.method && m.id !== undefined) {
      // The server asks us something: no special settings, and yes to registrations.
      const result = m.method === "workspace/configuration" ? m.params.items.map(() => null) : null;
      this.send({ id: m.id, result });
    } else if (m.method === "textDocument/publishDiagnostics") {
      this.onPublish?.(m.params.uri, m.params.diagnostics);
    } else if (typeof m.id === "number") {
      const waiting = this.pending.get(m.id);
      this.pending.delete(m.id);
      if (m.error) waiting?.reject(new Error(m.error.message));
      else waiting?.resolve(m.result);
    }
  }

  private send(message: object): void {
    if (this.failure) return;
    const body = JSON.stringify({ jsonrpc: "2.0", ...message });
    this.child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }
  private notify(method: string, params: object): void {
    this.send({ method, params });
  }
  private request(method: string, params: object, timeoutMs: number): Promise<any> {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`no answer to ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.send({ id, method, params });
    });
  }

  async diagnose(file: string, languageId: string, text: string): Promise<Diagnostic[]> {
    await this.ready;
    const uri = pathToFileURL(file).href;
    this.notify("workspace/didChangeWatchedFiles", { changes: [{ uri, type: 1 }, { uri, type: 2 }] });
    const published = this.pull ? undefined : this.waitForPublish(uri);
    this.notify("textDocument/didOpen", { textDocument: { uri, languageId, version: 1, text } });
    try {
      if (published) return await published;
      const report = await this.request("textDocument/diagnostic", { textDocument: { uri } }, 15_000);
      return report?.items ?? [];
    } finally {
      // Closed again, so the server reads later changes from disk.
      this.notify("textDocument/didClose", { textDocument: { uri } });
    }
  }

  /** Servers publish in several rounds without saying which is last, so wait for a quiet moment. */
  private waitForPublish(uri: string): Promise<Diagnostic[]> {
    return new Promise((resolve, reject) => {
      let quiet: NodeJS.Timeout | undefined;
      const limit = setTimeout(() => {
        this.onPublish = undefined;
        reject(new Error("no diagnostics arrived"));
      }, 15_000);
      this.onPublish = (from, items) => {
        if (from !== uri) return;
        clearTimeout(quiet);
        quiet = setTimeout(() => {
          clearTimeout(limit);
          this.onPublish = undefined;
          resolve(items);
        }, 1000);
      };
    });
  }

  stop(): void {
    try {
      if (this.child.pid) process.kill(-this.child.pid, "SIGKILL");
    } catch { /* already gone */ }
  }
}

export class LanguageServers {
  private workspace: string;
  private defs = new Map<string, ServerDef | undefined>();
  private clients = new Map<string, Client>();
  private off = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(workspace: string) {
    this.workspace = workspace;
  }

  /** The server that can check this file, if one is installed and has not been turned off. */
  serverFor(file: string): string | undefined {
    const language = LANGUAGES[path.extname(file).toLowerCase()];
    if (!language) return undefined;
    if (!this.defs.has(language)) this.defs.set(language, findServer(language, this.workspace));
    const name = this.defs.get(language)?.name;
    return name && !this.off.has(name) ? name : undefined;
  }

  turnOff(name: string): void {
    this.off.add(name);
    this.clients.get(name)?.stop();
    this.clients.delete(name);
  }

  /** Errors in the file, one per line, or an empty string. */
  check(file: string, text: string): Promise<string> {
    const run = async () => {
      const language = LANGUAGES[path.extname(file).toLowerCase()]!;
      const def = this.defs.get(language)!;
      let client = this.clients.get(def.name);
      if (!client) this.clients.set(def.name, (client = new Client(def, this.workspace)));
      const errors = (await client.diagnose(file, language, text)).filter((d) => (d.severity ?? 1) === 1);
      const lines = errors.slice(0, 20).map((d) => `${d.range.start.line + 1}:${d.range.start.character + 1} ${d.message}`);
      if (errors.length > 20) lines.push(`... and ${errors.length - 20} more`);
      return lines.join("\n");
    };
    const result = this.queue.then(run);
    this.queue = result.catch(() => {});
    return result;
  }

  stop(): void {
    for (const c of this.clients.values()) c.stop();
    this.clients.clear();
  }
}
