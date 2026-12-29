import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { RuleSchema, type Rule } from "./permissions.ts";

const ConfigSchema = z.strictObject({
  model: z.string().optional(),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
  permissions: z.array(RuleSchema).optional(),
});
type ConfigFile = z.infer<typeof ConfigSchema>;

export interface Config {
  model: string;
  effort: NonNullable<ConfigFile["effort"]>;
  userRules: Rule[];
  projectRules: Rule[];
}

export async function readIfExists(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

async function load(file: string): Promise<ConfigFile> {
  const text = await readIfExists(file);
  if (text === undefined) return {};
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new Error(`${file}: ${(e as Error).message}`);
  }
  const parsed = ConfigSchema.safeParse(json);
  if (!parsed.success) throw new Error(`${file}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

export async function loadConfig(workspace: string, home = homedir()): Promise<Config> {
  const user = await load(path.join(home, ".config/wecode/config.json"));
  const project = await load(path.join(workspace, "wecode.json"));
  return {
    model: project.model ?? user.model ?? "claude-opus-5-6",
    effort: project.effort ?? user.effort ?? "high",
    userRules: user.permissions ?? [],
    projectRules: project.permissions ?? [],
  };
}
