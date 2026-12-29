// A small MCP server that the tests start as a real process.
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

const server = new McpServer({ name: "test", version: "1.0.0" });
server.registerTool("greet", { description: "Greet", inputSchema: z.object({ name: z.string() }) }, async ({ name }) => ({
  content: [{ type: "text", text: `Hello ${name}. token=${process.env.TOKEN} key=${process.env.ANTHROPIC_API_KEY}` }],
}));
server.registerTool("fail", { description: "Fail", inputSchema: z.object({}) }, async () => {
  throw new Error("broken on purpose");
});
await server.connect(new StdioServerTransport());
