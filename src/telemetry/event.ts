export type GoogleProvider = 'google_ai_studio' | 'google_vertex_ai';
export type WrapProvider = GoogleProvider | 'openrouter' | 'antseed';
export type Provider = 'openai' | 'anthropic' | WrapProvider;
export type EndpointKind = 'responses' | 'chat' | 'embeddings' | 'messages' | 'google-generate' | 'google-embedding';
export type AttemptKind = 'primary' | 'retry' | 'fallback';
export type Status = 'success' | 'error' | 'cancelled';

/** Application metadata that can be supplied per wrapper or async context. */
export interface BrelloContext {
  endUser?: { id?: string; name?: string } | false;
  feature?: string;
  /** Opaque ID shared by the provider calls in one application operation. */
  logicalRequestId?: string;
  /** One-based position in that operation, from 1 through 100. */
  attemptIndex?: number;
  attemptKind?: AttemptKind;
  attributes?: Record<string, string | number | boolean> | false;
}

/** Provider counts normalized to the shared ingestion contract. */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: { fiveMinutes?: number; oneHour?: number };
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
