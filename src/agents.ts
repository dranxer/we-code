import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export interface AgentDef {
  name: string;
  description: string;
  tools: string[];
  model?: string;
  system: string;
  /** Defined by the repository rather than by the user. */
  fromProject?: boolean;
}

const READ_ONLY = ["read", "glob", "grep"];
const ALLOWED = [...READ_ONLY, "edit", "write", "shell", "webfetch"];

const EXPLORE: AgentDef = {
  name: "explore",
  description: "Read-only search across the codebase. Use for broad questions that need many files.",
  tools: READ_ONLY,
  system: "Your job is to search and read code to answer a question. You cannot change anything. Search broadly first, then read what matters.",
};

/** Markdown with a small header: `key: value` lines between two `---` lines. */
export function parseAgent(file: string, text: string): AgentDef {
  const fail = (why: string) => new Error(`${file}: ${why}`);
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text);
  if (!match) throw fail("must start with a header between two --- lines");
  const fields = new Map<string, string>();
  for (const line of match[1]!.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const field = /^(description|tools|model):\s*(.+?)\s*$/.exec(line);
    if (!field) throw fail(`cannot read "${line}". Use description, tools or model, each as "key: value"`);
    fields.set(field[1]!, field[2]!);
  }
  const description = fields.get("description");
  if (!description) throw fail("description is missing");
  const tools = fields.get("tools")?.split(",").map((t) => t.trim()).filter(Boolean) ?? READ_ONLY;
  const unknown = tools.filter((t) => !ALLOWED.includes(t));
  if (unknown.length) throw fail(`unknown tools: ${unknown.join(", ")}. Available: ${ALLOWED.join(", ")}`);
  const system = match[2]!.trim();
  if (!system) throw fail("instructions are missing below the header");
  const model = fields.get("model");
  return { name: path.basename(file, ".md"), description, tools, system, ...(model && { model }) };
}

/** Later sources win: built-in, then the user's, then the project's. */
export async function loadAgents(workspace: string, home = homedir()): Promise<Map<string, AgentDef>> {
  const agents = new Map([[EXPLORE.name, EXPLORE]]);
  const project = path.join(workspace, ".wecode/agents");
  for (const dir of [path.join(home, ".config/wecode/agents"), project]) {
    const files = await readdir(dir).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    for (const name of files.filter((f) => f.endsWith(".md")).sort()) {
      const file = path.join(dir, name);
      const agent = parseAgent(file, await readFile(file, "utf8"));
      agents.set(agent.name, dir === project ? { ...agent, fromProject: true } : agent);
    }
  }
  return agents;
}
