import path from "node:path";
import { z } from "zod";
import { run } from "../process.js";
import { defineTool } from "./tool.js";
const MAX_RESULTS = 200;
async function ripgrep(args, ctx, signal) {
    try {
        // --no-config: ignore user-level ripgrep settings so results are predictable.
        const r = await run("rg", ["--no-config", "--color=never", ...args], { cwd: ctx.workspace, signal, timeoutMs: 30_000, maxChars: 4_000_000 });
        if (r.timedOut)
            throw new Error("Search timed out. Narrow the path or pattern.");
        if (r.code !== 0 && r.code !== 1 && !r.output)
            throw new Error(`ripgrep failed with code ${r.code}`);
        if (r.code === 2 && !r.output.includes("\0"))
            throw new Error(r.output.trim());
        return r;
    }
    catch (e) {
        if (e.code === "ENOENT")
            throw new Error("ripgrep (rg) is not installed. Install it, for example with: brew install ripgrep");
        throw e;
    }
}
/** Hides files the read rules would ask about or deny, unless the user approved that exact file. */
function visible(ctx, target, file) {
    const rel = path.relative(ctx.workspace, file);
    const resource = rel.startsWith("../") ? file : rel;
    return file === target.abs || ctx.canRead(resource) ? resource : undefined;
}
function finish(lines, truncated) {
    if (!lines.length)
        return "No matches.";
    const more = lines.length > MAX_RESULTS || truncated;
    return lines.slice(0, MAX_RESULTS).join("\n") + (more ? `\n[Only the first ${MAX_RESULTS} results are shown. Narrow the search.]` : "");
}
export const globTool = defineTool({
    name: "glob",
    parallel: true,
    description: 'Find files by name pattern, such as "**/*.ts". Skips hidden and git-ignored files.',
    schema: z.object({ pattern: z.string(), path: z.string().optional().describe("Directory to search; default is the project") }),
    async prepare({ pattern, path: dir = "." }, ctx) {
        const target = await ctx.resolve(dir);
        return {
            requests: ctx.requests("glob", target),
            preview: `${pattern} in ${target.resource}`,
            async run(signal) {
                const r = await ripgrep(["--files", "--null", "--sort=path", `--glob=${pattern}`, "--", target.abs], ctx, signal);
                const files = r.output.split("\0").filter((f) => path.isAbsolute(f));
                return finish(files.flatMap((f) => visible(ctx, target, f) ?? []), r.truncated);
            },
        };
    },
});
export const grepTool = defineTool({
    name: "grep",
    parallel: true,
    description: "Search file contents with a regular expression (ripgrep syntax). Skips hidden and git-ignored files.",
    schema: z.object({
        pattern: z.string(),
        path: z.string().optional().describe("File or directory; default is the project"),
        glob: z.string().optional().describe('Only files matching this, such as "*.ts"'),
    }),
    async prepare({ pattern, path: where = ".", glob }, ctx) {
        const target = await ctx.resolve(where);
        return {
            requests: [...ctx.requests("grep", target), { action: "read", resource: target.resource }],
            preview: `${pattern} in ${target.resource}`,
            async run(signal) {
                const args = ["--line-number", "--with-filename", "--no-heading", "--null", "--sort=path", "--max-columns=500", "--max-columns-preview"];
                if (glob)
                    args.push(`--glob=${glob}`);
                const r = await ripgrep([...args, `--regexp=${pattern}`, "--", target.abs], ctx, signal);
                const lines = r.output.split("\n").flatMap((line) => {
                    const cut = line.indexOf("\0");
                    if (cut < 0)
                        return [];
                    const name = visible(ctx, target, line.slice(0, cut));
                    return name === undefined ? [] : [`${name}:${line.slice(cut + 1)}`];
                });
                return finish(lines, r.truncated);
            },
        };
    },
});
