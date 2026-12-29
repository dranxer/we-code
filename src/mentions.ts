import type { Permissions } from "./permissions.ts";
import { run } from "./process.ts";
import { numberLines } from "./tools/files.ts";
import type { ToolContext } from "./tools/tool.ts";

const MAX_ATTACHED = 60_000;

/** Adds the content of files the user mentions as @path. Anything that is not a readable file stays plain text. */
export async function attachMentions(prompt: string, ctx: ToolContext, permissions: Permissions): Promise<{ text: string; attached: string[] }> {
  const attached: string[] = [];
  const parts = [prompt];
  for (const [, , raw] of prompt.matchAll(/(^|\s)@(\S+)/g)) {
    for (const name of new Set([raw!, raw!.replace(/[.,;:!?)\]}'"]+$/, "")])) {
      const target = await ctx.resolve(name).catch(() => undefined);
      // Typing the path is the user's approval to read it, but a deny rule still holds.
      if (!target || attached.includes(target.resource) || permissions.check({ action: "read", resource: target.resource }) === "deny") continue;
      const text = await ctx.peek(target).catch(() => undefined);
      if (text === undefined || text.includes("\0")) continue;
      attached.push(target.resource);
      if (text.length > MAX_ATTACHED) parts.push(`[${target.resource} is too long to attach. Use the read tool.]`);
      else parts.push(`Content of ${target.resource}:\n${numberLines((await ctx.read(target)).split("\n"))}`);
      break;
    }
  }
  return { text: parts.join("\n\n"), attached };
}

export async function projectFiles(workspace: string): Promise<string[]> {
  try {
    const r = await run("rg", ["--no-config", "--files", "--sort=path"], { cwd: workspace, timeoutMs: 5000, maxChars: 4_000_000 });
    return r.truncated ? [] : r.output.split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

/** Best matches first: file name starts with it, file name contains it, path contains it. */
export function matchFiles(files: string[], query: string, limit = 8): string[] {
  const q = query.toLowerCase();
  const rank = (f: string) => {
    const path = f.toLowerCase();
    const name = path.slice(path.lastIndexOf("/") + 1);
    return name.startsWith(q) ? 0 : name.includes(q) ? 1 : path.includes(q) ? 2 : 3;
  };
  return files
    .map((f) => [rank(f), f] as const)
    .filter(([r]) => r < 3)
    .sort((a, b) => a[0] - b[0] || a[1].length - b[1].length)
    .slice(0, limit)
    .map(([, f]) => f);
}
