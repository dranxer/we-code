import { z } from "zod";
import { run } from "../process.ts";
import { defineTool } from "./tool.ts";

const shellEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("ANTHROPIC_")));

export const shellTool = defineTool({
  name: "shell",
  description: "Run a shell command in the project directory. Each call starts a new shell with no keyboard input. Processes still running when the command ends are stopped. Use the file and search tools instead of cat, sed or grep.",
  schema: z.object({
    command: z.string().min(1),
    timeout_seconds: z.number().int().min(1).max(600).optional().describe("Default 120"),
  }),
  async prepare({ command, timeout_seconds = 120 }, ctx) {
    return {
      requests: [{ action: "shell", resource: command.trim() }],
      preview: `$ ${command}`,
      async run(signal) {
        const r = await run("/bin/bash", ["-c", command], { cwd: ctx.workspace, env: shellEnv(), signal, timeoutMs: timeout_seconds * 1000 });
        const status = r.timedOut ? `Timed out after ${timeout_seconds}s` : `Exit code ${r.code}`;
        return `${status}\n${r.output || "(no output)"}`;
      },
    };
  },
});
