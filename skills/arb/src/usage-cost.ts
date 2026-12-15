import type { Sample } from "./usage-log.ts";

// Standard text API prices per million tokens. Sources and assumptions: README.
export const PRICE_DATE = "2026-12-14";
type Rates = [input: number, read: number, write: number, output: number, hourWrite?: number];
const prices = new Map<string, Rates>([
  ["gpt-6.3-astra", [8, 0.4, 10, 40]],
  ["gpt-6.2-astra", [8, 0.4, 10, 40]],
  ["gpt-6.2-sol", [2, 0.1, 2.5, 10]],
  ["gpt-6.1-terra", [1, 0.05, 1.25, 5]],
  ["gpt-6-luna", [0.1, 0.01, 0.125, 0.5]],
  ["gemini-4-carbon", [4, 0.2, 4, 20]],
  ["gemini-4-argon", [4, 0.2, 4, 20]],
  ["gemini-4-neon", [3, 0.15, 3, 15]],
  ["gemini-4-hydrogen", [1.5, 0.075, 1.5, 7.5]],
  ["gemini-3.8-flash", [0.75, 0.075, 0.75, 3.75]],
  ["claude-opus-5-5", [4, 0.2, 5, 20, 8]],
  ["claude-sonnet-5-5", [2, 0.1, 2.5, 10, 4]],
]);

export interface Cost {
  costUsd: number | null;
  unpricedTokens: number;
}

export function estimateCost({ tokens, model, hourWrites }: Sample, fallback: string | null): Cost {
  const name = (model ?? fallback ?? "").replace(/^(openai|anthropic|google)\//, "")
    .replace(/-(low|medium|high|xhigh|max)$/, "").replace(/-\d{8}$/, "");
  const rates = prices.get(name);
  const { input, cacheRead, cacheWrite, output } = tokens;
  const fresh = input - cacheRead - cacheWrite;
  if (!rates || fresh < 0 || !Number.isSafeInteger(hourWrites) || hourWrites < 0 || hourWrites > cacheWrite) {
    return { costUsd: null, unpricedTokens: tokens.total };
  }
  const [base, read, write, out, hour = write] = rates;
  const cost = fresh * base + cacheRead * read + (cacheWrite - hourWrites) * write
    + hourWrites * hour + output * out;
  return { costUsd: Math.round(cost * 1000) / 1e9, unpricedTokens: 0 };
}

export function sumCosts(items: Cost[]): Cost {
  // Accumulate nanodollars so sub-cent requests survive grouping by task and host.
  let nanos: number | null = null;
  let unpricedTokens = 0;
  for (const item of items) {
    if (item.costUsd !== null) nanos = (nanos ?? 0) + Math.round(item.costUsd * 1e9);
    unpricedTokens += item.unpricedTokens;
  }
  return { costUsd: nanos === null ? null : nanos / 1e9, unpricedTokens };
}
