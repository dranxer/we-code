import { z } from "zod";
import { defineTool } from "./tool.js";
const MAX_LINES = 2000;
const MAX_CHARS = 60_000;
export const numberLines = (lines, first = 1) => lines.map((l, i) => `${first + i}| ${l}`).join("\n");
export const readTool = defineTool({
    name: "read",
    parallel: true,
    description: `Read a text file. Returns numbered lines, up to ${MAX_LINES} at a time; use offset to continue. The "N| " prefix is not part of the file.`,
    schema: z.object({
        path: z.string().describe("Path relative to the project, or absolute"),
        offset: z.number().int().min(1).optional().describe("First line, from 1"),
        limit: z.number().int().min(1).max(MAX_LINES).optional(),
    }),
    async prepare({ path, offset = 1, limit = MAX_LINES }, ctx) {
        const target = await ctx.resolve(path);
        return {
            requests: ctx.requests("read", target),
            preview: target.resource,
            async run() {
                const lines = (await ctx.read(target)).split("\n");
                const out = [];
                let size = 0;
                let i = offset - 1;
                for (; i < lines.length && out.length < limit; i++) {
                    let line = lines[i];
                    if (line.length > 4000)
                        line = `${line.slice(0, 4000)} [... ${line.length - 4000} characters omitted]`;
                    size += line.length;
                    if (size > MAX_CHARS && out.length)
                        break;
                    out.push(`${i + 1}| ${line}`);
                }
                if (!out.length)
                    return `Offset ${offset} is past the end (${lines.length} lines).`;
                if (i < lines.length)
                    out.push(`[Showing up to line ${i} of ${lines.length}. Continue with offset ${i + 1}.]`);
                return out.join("\n");
            },
        };
    },
});
export const writeTool = defineTool({
    name: "write",
    description: "Create a file, or replace a whole file you have read. Prefer edit for changes to existing files.",
    schema: z.object({ path: z.string(), content: z.string() }),
    async prepare({ path, content }, ctx) {
        const target = await ctx.resolve(path);
        const before = await ctx.readFresh(target);
        return {
            requests: ctx.requests("edit", target),
            edited: target,
            preview: `${before === undefined ? "create" : "replace"} ${target.resource}`,
            diff: { before: before ?? "", after: content },
            async run() {
                await ctx.write(target, content);
                return `Wrote ${target.resource}`;
            },
        };
    },
});
export const editTool = defineTool({
    name: "edit",
    description: "Replace exact text in a file you have read. old_text must match exactly, whitespace included, and be unique unless replace_all is true.",
    schema: z.object({
        path: z.string(),
        old_text: z.string().min(1),
        new_text: z.string(),
        replace_all: z.boolean().optional(),
    }),
    async prepare({ path, old_text, new_text, replace_all = false }, ctx) {
        const target = await ctx.resolve(path);
        const before = await ctx.readFresh(target);
        if (before === undefined)
            throw new Error(`${target.resource} does not exist. Use write to create it.`);
        const count = before.split(old_text).length - 1;
        if (count === 0)
            throw new Error("old_text was not found. Read the file again and copy it exactly.");
        if (count > 1 && !replace_all)
            throw new Error(`old_text occurs ${count} times. Add surrounding lines or set replace_all.`);
        if (old_text === new_text)
            throw new Error("old_text and new_text are the same.");
        const after = before.split(old_text).join(new_text);
        return {
            requests: ctx.requests("edit", target),
            edited: target,
            preview: `edit ${target.resource}${count > 1 ? ` (${count} places)` : ""}`,
            diff: { before, after },
            async run() {
                await ctx.write(target, after);
                return `Edited ${target.resource} (${count} replacement${count > 1 ? "s" : ""})`;
            },
        };
    },
});
