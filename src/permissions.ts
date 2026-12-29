import { z } from "zod";

export const RuleSchema = z.object({
  action: z.string(),
  resource: z.string(),
  effect: z.enum(["allow", "ask", "deny"]),
});
export type Rule = z.infer<typeof RuleSchema>;
export type Effect = Rule["effect"];
export type Mode = "build" | "plan";
export interface Request { action: string; resource: string }

const rule = (action: string, resource: string, effect: Effect): Rule => ({ action, resource, effect });

const READ_ONLY_SHELL = ["pwd", "ls", "ls *", "git status", "git diff", "git log"].map((c) => rule("shell", c, "allow"));

const DEFAULTS: Rule[] = [
  rule("*", "*", "ask"),
  rule("read", "*", "allow"),
  rule("glob", "*", "allow"),
  rule("grep", "*", "allow"),
  rule("agent", "*", "allow"),
  rule("todo", "*", "allow"),
  ...[".env", "*/.env", ".env.*", "*/.env.*"].map((p) => rule("read", p, "ask")),
  rule("read", "*.env.example", "allow"),
  ...READ_ONLY_SHELL,
];

const PLAN: Rule[] = [
  rule("edit", "*", "deny"),
  rule("mcp", "*", "ask"),
  rule("unsandboxed", "*", "ask"),
  rule("shell", "*", "ask"),
  ...READ_ONLY_SHELL,
];

const RANK: Record<Effect, number> = { allow: 0, ask: 1, deny: 2 };

/** `*` matches anything, including `/`. File systems are often case-insensitive, so paths are too. */
function matches(pattern: string, value: string, ignoreCase: boolean): boolean {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${source}$`, ignoreCase ? "is" : "s").test(value);
}

const isCompound = (command: string) => /[;&|<>`$(){}\\\n\r]/.test(command);

/** Extracts sub-commands from compound shell strings, including $(...) and backtick substitutions. */
function splitCommands(command: string): string[] {
  const out: string[] = [];
  const collect = (s: string) => {
    for (const part of s.split(/&&|\|\||[;|&\n\r]/)) {
      const trimmed = part.trim().replace(/^[(\s]+|[)\s]+$/g, "");
      if (trimmed) out.push(trimmed);
    }
  };
  collect(command);
  for (const m of command.matchAll(/\$\(([^)]+)\)|`([^`]+)`/g)) {
    const inner = m[1] ?? m[2];
    if (inner) collect(inner);
  }
  return out;
}
const isCommand = (req: Request) => req.action === "shell" || req.action === "unsandboxed";

function evaluate(rules: Rule[], req: Request, fallback: Effect): Effect {
  const shell = isCommand(req);
  let effect = fallback;
  for (const r of rules) {
    if (!matches(r.action, req.action, false)) continue;
    if (!matches(r.resource, req.resource, !shell)) continue;
    // `git status*` must not approve `git status; rm -rf .`
    const partialAllow = shell && r.effect === "allow" && r.resource !== "*" && isCompound(req.resource);
    effect = partialAllow ? "ask" : r.effect;
  }
  return effect;
}

/** Files that control secrets, git hooks, helper agents or this tool's own rules. */
export const isProtected = (req: Request) =>
  !["shell", "unsandboxed", "webfetch"].includes(req.action) && /(^|\/)(\.(git|wecode)(\/|$)|\.env($|\.)|wecode\.json$)/i.test(req.resource);

export class Permissions {
  mode: Mode = "build";
  private grants: Request[] = [];
  private grantedActions = new Set<string>();
  private userRules: Rule[];
  private projectRules: Rule[];

  constructor(userRules: Rule[] = [], projectRules: Rule[] = []) {
    this.userRules = userRules;
    this.projectRules = projectRules;
  }

  check(req: Request): Effect {
    const parts = isCommand(req) ? splitCommands(req.resource) : [];
    // Rules that deny a shell command also deny it outside the sandbox.
    const candidates = [req, ...[...parts, ...(isCommand(req) ? [req.resource] : [])].map((resource) => ({ action: "shell", resource }))];
    // Each layer can only make the result stricter, so a repo's config cannot grant itself access.
    const layers = (r: Request): Effect[] => [
      evaluate([...DEFAULTS, ...this.userRules], r, "ask"),
      evaluate(this.projectRules, r, "allow"),
      this.mode === "plan" ? evaluate(PLAN, r, "allow") : "allow",
    ];
    if (candidates.some((c) => layers(c).includes("deny"))) return "deny";
    const effect = layers(req).reduce((a, b) => (RANK[b] > RANK[a] ? b : a));
    if (effect === "ask" && this.isGranted(req)) return "allow";
    return effect;
  }

  private isGranted(req: Request): boolean {
    if (isProtected(req)) return false;
    // What was fine while building may not be while planning.
    if (this.mode === "plan" && (isCommand(req) || req.action === "mcp")) return false;
    if (this.grantedActions.has(req.action)) return true;
    return this.grants.some((g) => {
      if (g.action !== req.action) return false;
      if (g.action === "webfetch") return URL.parse(g.resource)?.origin === URL.parse(req.resource)?.origin;
      return g.resource === req.resource;
    });
  }

  /** "Always" lasts for this process: all ordinary project edits, this website, or this exact command or path. */
  grant(req: Request): void {
    if (req.action === "edit") this.grantAll("edit");
    else this.grants.push(req);
  }

  /** Answers yes to every question of this kind. Deny rules and protected files are not affected. */
  grantAll(action: "edit" | "shell"): void {
    this.grantedActions.add(action);
  }
}
