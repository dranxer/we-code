import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { Message } from "./provider.ts";

export interface SessionData { id: string; workspace: string; system: string; messages: Message[]; tools?: string }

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

  static async latest(workspace: string, home = homedir()): Promise<Session | undefined> {
    const dir = directory(workspace, home);
    const files = await readdir(dir).catch(() => [] as string[]);
    const last = files.filter((f) => f.endsWith(".json")).sort().at(-1);
    if (!last) return undefined;
    const session = new Session(JSON.parse(await readFile(path.join(dir, last), "utf8")) as SessionData, home);
    session.repair();
    return session;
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
    await writeFile(`${file}.tmp`, JSON.stringify(this.data), { mode: 0o600 });
    await rename(`${file}.tmp`, file);
  }
}
