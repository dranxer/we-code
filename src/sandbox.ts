import { mkdir, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { run } from "./process.ts";

export interface SandboxConfig { enabled?: boolean | undefined; network?: boolean | undefined; write?: string[] | undefined }
export interface Sandbox {
  name: string;
  /** The program and arguments that run a shell command inside the sandbox. */
  wrap(command: string): [file: string, args: string[]];
}

interface Paths { writable: string[]; readOnly: string[]; secret: string[] }

const real = (p: string) => realpath(p).catch(() => p);
const kind = async (p: string) => {
  const s = await stat(p).catch(() => undefined);
  return s ? (s.isDirectory() ? "dir" : "file") : undefined;
};
const inHome = (home: string, list: string[]) => Promise.all(list.map((p) => real(path.join(home, p))));

async function findPaths(workspace: string, config: SandboxConfig, home: string): Promise<Paths> {
  const extra = (config.write ?? []).map((p) => (p.startsWith("~/") ? path.join(home, p.slice(2)) : path.resolve(workspace, p)));
  return {
    // The project, temporary files, and package manager caches.
    writable: [workspace, ...(await Promise.all(["/tmp", tmpdir(), ...extra].map(real))), ...(await inHome(home, [".npm", ".cache", "Library/Caches"]))],
    // Changing these could run code later, outside the sandbox, or change this tool's own rules.
    readOnly: [".git/hooks", ".git/config", ".wecode", "wecode.json"].map((p) => path.join(workspace, p)),
    secret: await inHome(home, [".ssh", ".aws", ".gnupg", ".kube", ".netrc", ".docker/config.json", ".config/gh", ".config/anthropic", ".config/wecode", ".local/share/wecode"]),
  };
}

function macSandbox({ writable, readOnly, secret }: Paths, workspace: string, network: boolean): Sandbox {
  const params: string[] = [];
  // Paths are passed as parameters, so no path can break out of the profile text.
  const sub = (p: string) => {
    params.push("-D", `P${params.length / 2}=${p}`);
    return `(subpath (param "P${params.length / 2 - 1}"))`;
  };
  const profile = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* ${writable.map(sub).join(" ")} (literal "/dev/null") (literal "/dev/zero") (regex #"^/dev/(tty|fd/|std)"))`,
    `(deny file-write* ${readOnly.map(sub).join(" ")})`,
    // Otherwise .git could be moved away and rebuilt with other hooks.
    `(deny file-write-unlink ${sub(path.join(workspace, ".git")).replace("subpath", "literal")})`,
    `(deny file-read* ${secret.map(sub).join(" ")})`,
    network ? "" : "(deny network*)",
  ].join("\n");
  return { name: "macOS sandbox", wrap: (command) => ["/usr/bin/sandbox-exec", ["-p", profile, ...params, "/bin/bash", "-c", command]] };
}

async function linuxSandbox({ writable, readOnly, secret }: Paths, workspace: string, network: boolean): Promise<Sandbox> {
  const args = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"];
  for (const p of writable) if (await kind(p)) args.push("--bind", p, p);
  // A mount point cannot be renamed, so .git cannot be moved away and rebuilt with other hooks.
  const git = path.join(workspace, ".git");
  if (await kind(git)) args.push("--bind", git, git);
  for (const p of readOnly) if (await kind(p)) args.push("--ro-bind", p, p);
  for (const p of secret) {
    const k = await kind(p);
    if (k) args.push(...(k === "dir" ? ["--tmpfs", p] : ["--ro-bind", "/dev/null", p]));
  }
  args.push("--unshare-pid", "--die-with-parent", "--new-session");
  if (!network) args.push("--unshare-net");
  return { name: "bubblewrap", wrap: (command) => ["bwrap", [...args, "/bin/bash", "-c", command]] };
}

/** Undefined when turned off, or when this system has no working sandbox. */
export async function createSandbox(workspace: string, config: SandboxConfig = {}, home = homedir()): Promise<Sandbox | undefined> {
  if (config.enabled === false) return undefined;
  const network = config.network ?? true;
  // npm fails without its cache folder and could not create it from inside.
  await mkdir(path.join(home, ".npm"), { recursive: true }).catch(() => {});
  const paths = await findPaths(workspace, config, home);
  const sandbox =
    process.platform === "darwin" ? macSandbox(paths, workspace, network) : process.platform === "linux" ? await linuxSandbox(paths, workspace, network) : undefined;
  if (!sandbox) return undefined;
  const [file, args] = sandbox.wrap("true");
  const works = await run(file, args, { cwd: workspace, timeoutMs: 5000 }).then((r) => r.code === 0, () => false);
  return works ? sandbox : undefined;
}
