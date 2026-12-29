import { z } from "zod";
import { defineTool } from "./tool.js";
export const agentTool = defineTool({
    name: "agent",
    parallel: true,
    description: "Give a task to a helper agent, which works on its own and returns a report. It cannot see this conversation, so include all it needs. Several calls in one reply run at the same time. Do simple lookups yourself.",
    schema: z.object({
        name: z.string().describe("Which helper, from the list in your instructions"),
        prompt: z.string().min(1).describe("The full task and what to report back"),
    }),
    async prepare({ name, prompt }, ctx) {
        const { delegate } = ctx;
        if (!delegate)
            throw new Error("Helper agents cannot start other agents.");
        return {
            requests: [{ action: "agent", resource: name }],
            preview: `${name}: ${prompt}`,
            label: name,
            run: (signal) => delegate(name, prompt, signal),
        };
    },
});
const MARK = { pending: "[ ]", in_progress: "[>]", done: "[x]" };
export const todoTool = defineTool({
    name: "todo",
    description: "Show the user your task list for work with three or more steps. Send the whole list each time, and update it as soon as a step is done.",
    schema: z.object({
        items: z.array(z.object({ task: z.string(), status: z.enum(["pending", "in_progress", "done"]) })).min(1),
    }),
    async prepare({ items }) {
        return {
            requests: [{ action: "todo", resource: "list" }],
            preview: `${items.filter((i) => i.status === "done").length} of ${items.length} done`,
            run: async () => items.map((i) => `${MARK[i.status]} ${i.task}`).join("\n"),
        };
    },
});
