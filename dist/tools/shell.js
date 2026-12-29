import { z } from "zod";
import { childEnv, run } from "../process.js";
import { defineTool } from "./tool.js";
const BLOCKED = /operation not permitted|read-only file system|permission denied|could not resolve host/i;
export const shellTool = defineTool({
    name: "shell",
    description: "Run a shell command in the project directory. Each call starts a new shell with no keyboard input. Processes still running when the command ends are stopped. Use the file and search tools instead of cat, sed or grep. Commands may run in a sandbox that can only write to the project and temporary folders and cannot read credentials; set outside_sandbox only when a command truly needs more, such as git push.",
    schema: z.object({
        command: z.string().min(1),
        timeout_seconds: z.number().int().min(1).max(600).optional().describe("Default 120"),
        outside_sandbox: z.boolean().optional().describe("The user is always asked first"),
    }),
    async prepare({ command, timeout_seconds = 120, outside_sandbox = false }, ctx) {
        const sandbox = outside_sandbox ? undefined : ctx.sandbox;
        const leaving = outside_sandbox && ctx.sandbox !== undefined;
        return {
            requests: [{ action: leaving ? "unsandboxed" : "shell", resource: command.trim() }],
            preview: `$ ${command}${leaving ? "\nThis runs OUTSIDE the sandbox, with your full user rights." : ""}`,
            async run(signal) {
                const [file, args] = sandbox?.wrap(command) ?? ["/bin/bash", ["-c", command]];
                const r = await run(file, args, { cwd: ctx.workspace, env: childEnv(), signal, timeoutMs: timeout_seconds * 1000 });
                const status = r.timedOut ? `Timed out after ${timeout_seconds}s` : `Exit code ${r.code}`;
                const hint = sandbox && r.code !== 0 && BLOCKED.test(r.output) ? "\n[The sandbox may have blocked this. If the command really needs more access, run it again with outside_sandbox.]" : "";
                return `${status}\n${r.output || "(no output)"}${hint}`;
            },
        };
    },
});
