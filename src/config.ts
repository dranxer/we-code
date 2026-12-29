import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { McpServerSchema } from "./mcp.ts";
import { splitModel } from "./models.ts";
import { RuleSchema, type Rule } from "./permissions.ts";

/** What a project may set. It must not be able to start programs or redirect API keys. */
const ProjectSchema = z.strictObject({
  model: z.string().optional(),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
  permissions: z.array(RuleSchema).optional(),
});
const UserSchema = ProjectSchema.extend({
  providers: z.record(z.string().regex(/^[\w-]+$/), z.strictObject({ baseURL: z.url(), apiKeyEnv: z.string().optional() })).optional(),
  mcp: z.record(z.string().regex(/^[\w-]+$/), McpServerSchema).optional(),
  sandbox: z.strictObject({ enabled: z.boolean().optional(), network: z.boolean().optional(), write: z.array(z.string()).optional() }).optional(),
});
type UserFile = z.infer<typeof UserSchema>;

export interface Config {
  model: string;
  effort: NonNullable<UserFile["effort"]>;
  userRules: Rule[];
  projectRules: Rule[];
  providers: NonNullable<UserFile["providers"]>;
  mcp: NonNullable<UserFile["mcp"]>;
  sandbox: NonNullable<UserFile["sandbox"]>;
}

export async function readIfExists(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

async function load<S extends z.ZodType>(file: string, schema: S): Promise<z.output<S>> {
  const text = await readIfExists(file);
  if (text === undefined) return schema.parse({});
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new Error(`${file}: ${(e as Error).message}`);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new Error(`${file}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

export async function loadConfig(workspace: string, home = homedir()): Promise<Config> {
  const user = await load(path.join(home, ".config/wecode/config.json"), UserSchema);
  const project = await load(path.join(workspace, "wecode.json"), ProjectSchema);
  const model = user.model ?? "claude-opus-5-6";
  if (project.model && splitModel(project.model).provider !== splitModel(model).provider)
    throw new Error(`wecode.json asks for ${project.model}, but a project cannot change the provider your code is sent to. Set it with --model or in your own config.`);
  return {
    model: project.model ?? model,
    effort: project.effort ?? user.effort ?? "high",
    userRules: user.permissions ?? [],
    projectRules: project.permissions ?? [],
    providers: user.providers ?? {},
    mcp: user.mcp ?? {},
    sandbox: user.sandbox ?? {},
  };
}
