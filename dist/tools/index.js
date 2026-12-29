import { agentTool, todoTool } from "./delegate.js";
import { editTool, readTool, writeTool } from "./files.js";
import { globTool, grepTool } from "./search.js";
import { shellTool } from "./shell.js";
import { webfetchTool } from "./web.js";
// Keep this order fixed: the tool list is the start of the cached prompt.
export const TOOLS = [readTool, globTool, grepTool, editTool, writeTool, shellTool, webfetchTool, todoTool, agentTool];
