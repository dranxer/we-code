import { agentTool, todoTool } from "./delegate.ts";
import { editTool, readTool, writeTool } from "./files.ts";
import { globTool, grepTool } from "./search.ts";
import { shellTool } from "./shell.ts";
import type { Tool } from "./tool.ts";
import { webfetchTool } from "./web.ts";

// Keep this order fixed: the tool list is the start of the cached prompt.
export const TOOLS: Tool[] = [readTool, globTool, grepTool, editTool, writeTool, shellTool, webfetchTool, todoTool, agentTool];
