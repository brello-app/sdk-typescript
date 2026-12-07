import type { TokenUsage } from '../telemetry/event.js';
import { count, object } from '../telemetry/metadata.js';

/** Normalize the native SDK's camel-case fields and the compatible wire format. */
export function openRouterUsage(value: unknown): TokenUsage | null {
  const usage = object(value);
  const inputTokens = count(usage.promptTokens ?? usage.prompt_tokens);
  const outputTokens = count(usage.completionTokens ?? usage.completion_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return null;
  const details = object(usage.promptTokensDetails ?? usage.prompt_tokens_details);
  const cacheRead = count(details.cachedTokens ?? details.cached_tokens);
  return {
    inputTokens,
    outputTokens,
    ...(cacheRead !== undefined && cacheRead <= inputTokens ? { cacheReadInputTokens: cacheRead } : {}),
  };
}
