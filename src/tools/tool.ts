import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { z } from "zod";
import { readIfExists } from "../config.ts";
import type { Request } from "../permissions.ts";
import type { Sandbox } from "../sandbox.ts";

export interface Diff { before: string; after: string }

export interface Plan {
  /** What must be permitted before `run` is called. */
  requests: Request[];
  /** Shown to the user when approval is needed. */
  preview: string;
  /** Names this call when several run at once. */
  label?: string;
  /** The change this call makes, shown to the user. */
  diff?: Diff;
  /** The file this call changes, checked for errors afterwards. */
  edited?: Target;
  run(signal: AbortSignal): Promise<string>;
}

export interface Tool<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  schema: S;
  /** Sent to the model instead of `schema`, for tools described by someone else. */
  jsonSchema?: Record<string, unknown>;
  /** Slow and independent, so neighbouring calls may run at the same time. */
  parallel?: boolean;
  prepare(input: z.output<S>, ctx: ToolContext): Promise<Plan>;
}
export const defineTool = <S extends z.ZodType>(tool: Tool<S>): Tool => tool as unknown as Tool;

export interface Target { abs: string; resource: string; outside: boolean }

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

type Turn = Map<string, { before: string | undefined; after: string }>;

export class ToolContext {
  readonly workspace: string;
  readonly canRead: (resource: string) => boolean;
  /** Starts a helper agent. Unset inside helpers. */
  delegate?: (name: string, prompt: string, signal: AbortSignal) => Promise<string>;
  sandbox?: Sandbox;
  private seen = new Map<string, string>();
  private turns: Turn[] = [];

  /** `workspace` must already be a real path. */
  constructor(workspace: string, canRead: (resource: string) => boolean) {
    this.workspace = workspace;
    this.canRead = canRead;
  }

  /** For a helper agent: shares undo history, but not which files have been read. */
  fork(): ToolContext {
    const copy = new ToolContext(this.workspace, this.canRead);
    copy.turns = this.turns;
    if (this.sandbox) copy.sandbox = this.sandbox;
    return copy;
  }

  /** A new conversation has not seen any files yet. */
  forget(): void {
    this.seen.clear();
  }

  /** Resolves symlinks, so a link inside the project cannot hide a target outside it. */
  async resolve(input: string): Promise<Target> {
    const expanded = input === "~" || input.startsWith("~/") ? path.join(homedir(), input.slice(1)) : input;
    let existing = path.resolve(this.workspace, expanded);
    const missing: string[] = [];
    for (;;) {
      try {
        existing = await realpath(existing);
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        if (await lstat(existing).catch(() => undefined)) throw new Error(`${input}: broken symbolic link`);
        missing.unshift(path.basename(existing));
        existing = path.dirname(existing);
      }
    }
    const abs = path.join(existing, ...missing);
    const relative = path.relative(this.workspace, abs);
    const outside = relative === ".." || relative.startsWith("../") || path.isAbsolute(relative);
    return { abs, outside, resource: outside ? abs : relative || "." };
  }

  requests(action: string, target: Target): Request[] {
    const main = { action, resource: target.resource };
    return target.outside ? [{ action: "external_directory", resource: target.abs }, main] : [main];
  }

  async read(target: Target): Promise<string> {
    const buffer = await readFile(target.abs);
    if (buffer.includes(0)) throw new Error(`${target.resource} is a binary file`);
    const text = buffer.toString("utf8");
    this.seen.set(target.abs, hash(text));
    return text;
  }

  peek(target: Target): Promise<string | undefined> {
    return readIfExists(target.abs);
  }

  /** Current text, but only if the model has seen exactly this version. */
  async readFresh(target: Target): Promise<string | undefined> {
    const text = await readIfExists(target.abs);
    if (text === undefined) return undefined;
    const seen = this.seen.get(target.abs);
    if (!seen) throw new Error(`Read ${target.resource} before changing it.`);
    if (seen !== hash(text)) throw new Error(`${target.resource} changed since it was read. Read it again.`);
    return text;
  }

  async write(target: Target, text: string): Promise<void> {
    const before = await this.readFresh(target);
    await mkdir(path.dirname(target.abs), { recursive: true });
    await writeFile(target.abs, text);
    this.seen.set(target.abs, hash(text));
    const turn = this.turns.at(-1);
    turn?.set(target.abs, { before: turn.has(target.abs) ? turn.get(target.abs)!.before : before, after: text });
  }

  beginTurn(): void {
    if (this.turns.at(-1)?.size !== 0) this.turns.push(new Map());
  }

  /** Reverts file tool changes from the last turn that made any. Shell changes are not tracked. */
  async undo(): Promise<{ restored: string[]; skipped: string[] }> {
    while (this.turns.at(-1)?.size === 0) this.turns.pop();
    const turn = this.turns.pop() ?? (new Map() as Turn);
    const restored: string[] = [];
    const skipped: string[] = [];
    for (const [file, { before, after }] of turn) {
      const name = path.relative(this.workspace, file);
      if ((await readIfExists(file)) !== after) {
        skipped.push(name);
        continue;
      }
      if (before === undefined) await rm(file);
      else await writeFile(file, before);
      this.seen.delete(file);
      restored.push(name);
    }
    return { restored, skipped };
  }
}
