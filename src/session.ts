import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, stat, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { Message } from "./provider.ts";

export interface SessionData { id: string; workspace: string; system: string; messages: Message[]; tools?: string; title?: string }

const directory = (workspace: string, home: string) =>
  path.join(home, ".local/share/wecode/sessions", createHash("sha256").update(workspace).digest("hex").slice(0, 16));

export class Session {
  readonly data: SessionData;
  private home: string | undefined;
  /** Without a home directory the session is kept in memory only. */
  constructor(data: SessionData, home: string | undefined) {
    this.data = data;
    this.home = home;
  }

  static create(workspace: string, system: string, home = homedir()): Session {
    const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
    return new Session({ id, workspace, system, messages: [] }, home);
  }

  static temporary(workspace: string, system: string): Session {
    return new Session({ id: "temporary", workspace, system, messages: [] }, undefined);
  }

  /**
   * The API ties saved reasoning to the exact tool list it was written with, and rejects it
   * after that list changes. When we-code was updated since, drop the reasoning and keep the rest.
   */
  adoptTools(version: string): void {
    if (this.data.tools === version) return;
    this.data.tools = version;
    this.data.messages = this.data.messages.flatMap((m) => {
      if (m.role !== "assistant" || typeof m.content === "string") return [m];
      const content = m.content.filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking");
      return content.length ? [{ ...m, content }] : [];
    });
  }

  private static async files(workspace: string, home: string): Promise<string[]> {
    const names = await readdir(directory(workspace, home)).catch(() => [] as string[]);
    return names.filter((f) => f.endsWith(".json")).sort().reverse();
  }

  static async load(workspace: string, id: string, home = homedir()): Promise<Session> {
    const file = path.join(directory(workspace, home), `${id}.json`);
    const session = new Session(JSON.parse(await readFile(file, "utf8")) as SessionData, home);
    session.repair();
    return session;
  }

  static async latest(workspace: string, home = homedir()): Promise<Session | undefined> {
    const [last] = await this.files(workspace, home);
    return last ? this.load(workspace, path.basename(last, ".json"), home) : undefined;
  }

  /** The newest 50 sessions. Corrupted or unreadable session files are skipped. */
  static async list(workspace: string, home = homedir()): Promise<{ id: string; title: string; when: string }[]> {
    const files = (await this.files(workspace, home)).slice(0, 50);
    const entries = await Promise.all(files.map(async (f) => {
      try {
        const file = path.join(directory(workspace, home), f);
        const { id, title } = JSON.parse(await readFile(file, "utf8")) as SessionData;
        if (!id) return undefined;
        return { id, title: title ?? id, when: (await stat(file)).mtime.toLocaleString() };
      } catch {
        return undefined;
      }
    }));
    return entries.filter((e): e is NonNullable<typeof e> => e !== undefined);
  }

  /** Every tool call needs a result, even if the program stopped halfway. */
  private repair(): void {
    const last = this.data.messages.at(-1);
    if (last?.role !== "assistant" || typeof last.content === "string") return;
    const calls = last.content.filter((b) => b.type === "tool_use");
    if (!calls.length) return;
    this.data.messages.push({
      role: "user",
      content: calls.map((c) => ({ type: "tool_result", tool_use_id: c.id, is_error: true, content: "The program stopped here. This call may or may not have run; check before repeating it." })),
    });
  }

  async append(message: Message): Promise<void> {
    this.data.messages.push(message);
    if (this.home === undefined) return;
    const dir = directory(this.data.workspace, this.home);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${this.data.id}.json`);
    const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
    await writeFile(tmp, JSON.stringify(this.data), { mode: 0o600 });
    await rename(tmp, file);
  }
}
