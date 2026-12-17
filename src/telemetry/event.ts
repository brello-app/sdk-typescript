export type GoogleProvider = 'google_ai_studio' | 'google_vertex_ai';
export type WrapProvider = GoogleProvider | 'openrouter' | 'antseed';
export type Provider = 'openai' | 'anthropic' | WrapProvider;
export type EndpointKind = 'responses' | 'chat' | 'embeddings' | 'messages' | 'google-generate' | 'google-embedding';
/** Use `primary` for the first call, `retry` for a repeat, and `fallback` for an alternate route. */
export type AttemptKind = 'primary' | 'retry' | 'fallback';
export type Status = 'success' | 'error' | 'cancelled';

/** Application metadata that can be supplied per wrapper or async context. */
export interface BrelloContext {
  /** Project-scoped application user. Pass `false` to omit it for a call. */
  endUser?: { id?: string; name?: string } | false;
  /** Feature name used to group usage, up to 64 characters. */
  feature?: string;
  /** Opaque operation ID, up to 128 characters. Pass the same ID on the first call and all retries or fallbacks. */
  logicalRequestId?: string;
  /** One-based position in that operation, from 1 through 100. */
  attemptIndex?: number;
  /** Pair with `logicalRequestId` and `attemptIndex` to classify this attempt. */
  attemptKind?: AttemptKind;
  /** Additional tags such as a plan name. Pass `false` to omit them for a call. */
  attributes?: Record<string, string | number | boolean> | false;
}

/** Provider counts normalized to the shared ingestion contract. */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens?: number;
  reasoningTokens?: number;
  cacheCreationInputTokens?: { fiveMinutes?: number; oneHour?: number };
}

export interface AntseedCostEstimate {
  currency: 'USD';
  amount: string;
  source: 'antseed_response' | 'antseed_stream';
}

/**
 * Wire format for a single provider invocation. Event IDs survive retries.
 * Keep request bodies, response content, and provider credentials out of it.
 */
export interface TelemetryEvent {
  id: string;
  type: 'llm.request';
  occurredAt: string;
  durationMs: number;
  provider: Provider;
  endpointKind?: EndpointKind;
  model: string;
  requestedModel?: string;
  resolvedModel?: string;
  routedProvider?: string;
  reportedCostCredits?: number;
  costEstimate?: AntseedCostEstimate;
  logicalRequestId?: string;
  attemptIndex?: number;
  attemptKind?: AttemptKind;
  status: Status;
  usage: TokenUsage | null;
  providerRequestId?: string;
  feature?: string;
  endUser?: Exclude<BrelloContext['endUser'], false> | {
    idHash: string; algorithm: 'hmac-sha256'; keyVersion: '1';
  };
  attributes?: Exclude<BrelloContext['attributes'], false>;
  billing?: { serviceTier: string };
  error?: { code?: string; httpStatus?: number };
}

/** Validated context before the transport applies collection settings and hashing. */
export type EventContext = Pick<TelemetryEvent, 'feature' | 'attributes' | 'logicalRequestId' | 'attemptIndex' | 'attemptKind'> & {
  endUser?: Exclude<BrelloContext['endUser'], false>;
};
