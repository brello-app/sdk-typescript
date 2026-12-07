import type { TokenUsage } from '../telemetry/event.js';
import { text } from '../telemetry/metadata.js';

/**
 * Per-response pricing from an Antseed buyer proxy or gateway. Each request can
 * be served by a different seller at its own price, so cost comes from the
 * response headers instead of a model price table.
 */
export interface AntseedPricing {
  /** Cost of this request in USD, sent on non-streaming responses. */
  costUsd?: number;
  /** The seller's free allowance covered the request. */
  free: boolean;
  /** The serving seller's prices in USD per million tokens, sent on every response. */
  inputUsdPerMillion?: number;
  outputUsdPerMillion?: number;
  cachedInputUsdPerMillion?: number;
  peerId?: string;
  requestId?: string;
}

function usd(headers: Headers, name: string): number | undefined {
  const raw = headers.get(name)?.trim();
  if (!raw || !/^\d+(\.\d+)?$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

export function antseedPricing(headers: Headers): AntseedPricing {
  return {
    costUsd: usd(headers, 'x-antseed-estimated-cost-usd'),
    free: headers.get('x-antseed-free-tier')?.trim().toLowerCase() === 'covered',
    inputUsdPerMillion: usd(headers, 'x-antseed-input-usd-per-million'),
    outputUsdPerMillion: usd(headers, 'x-antseed-output-usd-per-million'),
    cachedInputUsdPerMillion: usd(headers, 'x-antseed-cached-input-usd-per-million'),
    peerId: text(headers.get('x-antseed-peer-id'), 128),
    requestId: text(headers.get('x-antseed-request-id'), 256),
  };
}

/**
 * Prefer the cost the response reports. Streamed responses send headers before
 * token counts are known, so price the final usage with the seller's rates,
 * the same way Antseed does: cache reads at the cached rate when the seller
 * sets one, otherwise as regular input.
 */
export function antseedCost(pricing: AntseedPricing, usage: TokenUsage | null): number | undefined {
  if (pricing.costUsd !== undefined) return pricing.costUsd;
  if (pricing.free) return 0;
  const input = pricing.inputUsdPerMillion;
  const output = pricing.outputUsdPerMillion;
  if (!usage || input === undefined || output === undefined) return undefined;
  const cached = Math.min(usage.cacheReadInputTokens ?? 0, usage.inputTokens);
  const cost = ((usage.inputTokens - cached) * input + cached * (pricing.cachedInputUsdPerMillion ?? input) +
    usage.outputTokens * output) / 1_000_000;
  return Number.isFinite(cost) ? cost : undefined;
}
