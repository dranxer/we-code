import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { z } from "zod";
export const McpServerSchema = z.union([
    z.strictObject({ command: z.string(), args: z.array(z.string()).optional(), env: z.record(z.string(), z.string()).optional() }),
    z.strictObject({ url: z.url(), headers: z.record(z.string(), z.string()).optional() }),
]);
const MAX_CHARS = 60_000;
/** "$NAME" values come from the environment, so secrets need not be written in the config file. */
const expand = (values = {}) => Object.fromEntries(Object.entries(values).map(([k, v]) => {
    if (!/^\$\w+$/.test(v))
        return [k, v];
    const value = process.env[v.slice(1)];
    if (value === undefined)
        throw new Error(`${v} is not set`);
    return [k, value];
}));
async function connect(name, server, cwd) {
    const client = new Client({ name: "we-code", version: "0.1.0" });
    const transport = "url" in server
        ? new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: expand(server.headers) } })
        : new StdioClientTransport({ command: server.command, args: server.args ?? [], cwd, stderr: "ignore", env: { ...getDefaultEnvironment(), ...expand(server.env) } });
    try {
        await client.connect(transport, { timeout: 20_000 });
        const { tools } = await client.listTools(undefined, { timeout: 20_000 });
        return {
            client,
            tools: tools.map((t) => {
                const fullName = `${name}__${t.name}`.replace(/[^\w-]/g, "_").slice(0, 64);
                return {
                    name: fullName,
                    description: (t.description ?? t.name).slice(0, 4000),
                    // The server validates its own input.
                    schema: z.record(z.string(), z.unknown()),
                    jsonSchema: t.inputSchema,
                    async prepare(input) {
                        const args = input;
                        return {
                            requests: [{ action: "mcp", resource: fullName }],
                            preview: `${name}: ${t.name}\n${JSON.stringify(args, null, 2)}`,
                            async run(signal) {
                                const result = await client.callTool({ name: t.name, arguments: args }, { signal, timeout: 300_000 });
                                const text = result.content.map((c) => (c.type === "text" ? c.text : `[${c.type} content is not supported]`)).join("\n");
                                const short = text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}\n[${text.length - MAX_CHARS} characters omitted]` : text;
                                if (result.isError)
                                    throw new Error(short || "The tool failed.");
                                return short || "(no output)";
                            },
                        };
                    },
                };
            }),
        };
    }
    catch (e) {
        await client.close().catch(() => { });
        throw e;
    }
}
/** Starts all servers together. One that fails is reported and left out. */
export async function connectAll(servers, cwd) {
    const problems = [];
    const clients = [];
    const tools = new Map();
    const results = await Promise.all(Object.entries(servers).map(async ([name, server]) => {
        try {
            return await connect(name, server, cwd);
        }
        catch (e) {
            problems.push(`MCP server ${name} is not available: ${e.message}`);
            return undefined;
        }
    }));
    for (const r of results) {
        if (!r)
            continue;
        clients.push(r.client);
        for (const t of r.tools)
            tools.has(t.name) ? problems.push(`Two MCP tools are called ${t.name}; the second is ignored.`) : tools.set(t.name, t);
    }
    return {
        // Sorted, so the tool list is the same every time and the prompt cache keeps working.
        tools: [...tools.values()].sort((a, b) => (a.name < b.name ? -1 : 1)),
        problems,
        close: () => Promise.all(clients.map((c) => c.close().catch(() => { }))),
    };
}
