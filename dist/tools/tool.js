import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { readIfExists } from "../config.js";
export const defineTool = (tool) => tool;
const hash = (text) => createHash("sha256").update(text).digest("hex");
export class ToolContext {
    workspace;
    canRead;
    /** Starts a helper agent. Unset inside helpers. */
    delegate;
    sandbox;
    seen = new Map();
    turns = [];
    /** `workspace` must already be a real path. */
    constructor(workspace, canRead) {
        this.workspace = workspace;
        this.canRead = canRead;
    }
    /** For a helper agent: shares undo history, but not which files have been read. */
    fork() {
        const copy = new ToolContext(this.workspace, this.canRead);
        copy.turns = this.turns;
        if (this.sandbox)
            copy.sandbox = this.sandbox;
        return copy;
    }
    /** A new conversation has not seen any files yet. */
    forget() {
        this.seen.clear();
    }
    /** Resolves symlinks, so a link inside the project cannot hide a target outside it. */
    async resolve(input) {
        const expanded = input === "~" || input.startsWith("~/") ? path.join(homedir(), input.slice(1)) : input;
        let existing = path.resolve(this.workspace, expanded);
        const missing = [];
        for (;;) {
            try {
                existing = await realpath(existing);
                break;
            }
            catch (e) {
                if (e.code !== "ENOENT")
                    throw e;
                if (await lstat(existing).catch(() => undefined))
                    throw new Error(`${input}: broken symbolic link`);
                missing.unshift(path.basename(existing));
                existing = path.dirname(existing);
            }
        }
        const abs = path.join(existing, ...missing);
        const relative = path.relative(this.workspace, abs);
        const outside = relative === ".." || relative.startsWith("../") || path.isAbsolute(relative);
        return { abs, outside, resource: outside ? abs : relative || "." };
    }
    requests(action, target) {
        const main = { action, resource: target.resource };
        return target.outside ? [{ action: "external_directory", resource: target.abs }, main] : [main];
    }
    async read(target) {
        const buffer = await readFile(target.abs);
        if (buffer.includes(0))
            throw new Error(`${target.resource} is a binary file`);
        const text = buffer.toString("utf8");
        this.seen.set(target.abs, hash(text));
        return text;
    }
    peek(target) {
        return readIfExists(target.abs);
    }
    /** Current text, but only if the model has seen exactly this version. */
    async readFresh(target) {
        const text = await readIfExists(target.abs);
        if (text === undefined)
            return undefined;
        const seen = this.seen.get(target.abs);
        if (!seen)
            throw new Error(`Read ${target.resource} before changing it.`);
        if (seen !== hash(text))
            throw new Error(`${target.resource} changed since it was read. Read it again.`);
        return text;
    }
    async write(target, text) {
        const before = await this.readFresh(target);
        await mkdir(path.dirname(target.abs), { recursive: true });
        await writeFile(target.abs, text);
        this.seen.set(target.abs, hash(text));
        const turn = this.turns.at(-1);
        turn?.set(target.abs, { before: turn.has(target.abs) ? turn.get(target.abs).before : before, after: text });
    }
    beginTurn() {
        if (this.turns.at(-1)?.size !== 0)
            this.turns.push(new Map());
    }
    /** Reverts file tool changes from the last turn that made any. Shell changes are not tracked. */
    async undo() {
        while (this.turns.at(-1)?.size === 0)
            this.turns.pop();
        const turn = this.turns.pop() ?? new Map();
        const restored = [];
        const skipped = [];
        for (const [file, { before, after }] of turn) {
            const name = path.relative(this.workspace, file);
            if ((await readIfExists(file)) !== after) {
                skipped.push(name);
                continue;
            }
            if (before === undefined)
                await rm(file);
            else
                await writeFile(file, before);
            this.seen.delete(file);
            restored.push(name);
        }
        return { restored, skipped };
    }
}
