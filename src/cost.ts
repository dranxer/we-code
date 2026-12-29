import type { Usage } from "./agent.ts";
import { splitModel } from "./models.ts";

/** Prices in USD per 1M tokens: [input, cacheRead, output]. */
interface Price { input: number; cacheRead: number; output: number }

const PRICES: [pattern: RegExp, price: Price][] = [
  [/claude-opus/i, { input: 15, cacheRead: 1.5, output: 75 }],
  [/claude-sonnet/i, { input: 3, cacheRead: 0.3, output: 15 }],
  [/claude-haiku/i, { input: 0.8, cacheRead: 0.08, output: 4 }],
  [/gemini-2\.5-pro/i, { input: 1.25, cacheRead: 0.31, output: 10 }],
  [/gemini-2\.5-flash-lite/i, { input: 0.1, cacheRead: 0.025, output: 0.4 }],
  [/gemini-2\.5-flash/i, { input: 0.3, cacheRead: 0.075, output: 2.5 }],
  [/gemini-2\.0-flash/i, { input: 0.1, cacheRead: 0.025, output: 0.4 }],
  [/gpt-4o-mini/i, { input: 0.15, cacheRead: 0.075, output: 0.6 }],
  [/gpt-4o/i, { input: 2.5, cacheRead: 1.25, output: 10 }],
  [/gpt-4\.1-mini/i, { input: 0.4, cacheRead: 0.1, output: 1.6 }],
  [/gpt-4\.1-nano/i, { input: 0.1, cacheRead: 0.025, output: 0.4 }],
  [/gpt-4\.1/i, { input: 2, cacheRead: 0.5, output: 8 }],
  [/o3-mini|o4-mini/i, { input: 1.1, cacheRead: 0.275, output: 4.4 }],
  [/\bo3\b/i, { input: 2, cacheRead: 0.5, output: 8 }],
];

export function priceFor(model: string): Price | undefined {
  const { provider, id } = splitModel(model);
  if (provider === "ollama") return { input: 0, cacheRead: 0, output: 0 };
  return PRICES.find(([re]) => re.test(id))?.[1];
}

/**
 * Estimates USD cost for one usage report.
 * `usage.input` is total prompt tokens (uncached + cached), so uncached = input - cached.
 */
export function estimateCost(model: string, usage: Usage): number | undefined {
  const p = priceFor(model);
  if (!p) return undefined;
  const uncached = Math.max(0, usage.input - usage.cached);
  return (uncached * p.input + usage.cached * p.cacheRead + usage.output * p.output) / 1_000_000;
}

export function formatCost(usd: number): string {
  if (usd === 0) return "$0.00";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}
