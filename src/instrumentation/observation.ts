import { randomUUID } from 'node:crypto';
import type { EndpointKind, EventContext, Provider, Status, TelemetryEvent, TokenUsage } from '../telemetry/event.js';
import { count, object, text } from '../telemetry/metadata.js';
import { antseedCost, antseedPricing, type AntseedPricing } from './antseed.js';
import { googleEmbeddingUsage, googleGenerationUsage, googleModelId, googleServiceTier } from './google-usage.js';
import { openRouterUsage } from './openrouter.js';
import { readUsage } from './provider-usage.js';

export type RecordEvent = (event: TelemetryEvent) => void;

/**
 * Accumulate metadata for one provider invocation. Promise handlers, stream
 * events, and iterator callbacks can all report completion. The done flag
 * ensures that only the first terminal signal creates a telemetry event.
 */
export class Observation {
  // Elapsed time uses a monotonic clock. The event timestamp uses UTC wall time.
  private readonly start = performance.now();
  private readonly occurredAt = new Date().toISOString();
  private done = false;
  private readonly requestedModel?: string;
  private routedProvider?: string;
  private reportedCostCredits?: number;
  private resolvedModel?: string;
  private requestId?: string;
  private usage: unknown;
  private normalizedUsage?: TokenUsage | null;
  private googleUsage: TokenUsage | null = null;
  private serviceTier?: string;
  private antseed?: AntseedPricing;
  private streamed = false;

  constructor(
    readonly endpoint: EndpointKind,
    readonly provider: Provider,
    model: string | undefined,
    private readonly context: EventContext,
    private readonly record: RecordEvent,
  ) {
    this.requestedModel = model !== undefined && (endpoint === 'google-generate' || endpoint === 'google-embedding')
      ? googleModelId(model) : model;
  }

  headers(value: unknown): void {
    const response = object(value);
    if (response.headers instanceof Headers) {
      if (this.provider === 'antseed') {
        this.antseed = antseedPricing(response.headers);
        this.routedProvider = this.antseed.peerId ?? this.routedProvider;
        this.requestId ??= this.antseed.requestId;
      }
      this.requestId ??= text(response.headers.get(this.endpoint === 'messages' ? 'request-id' : 'x-request-id'), 256);
    }
  }

  responseId(value: unknown): void {
    this.requestId ??= text(value, 256);
  }

  modelResponse(modelId: unknown, requestId: unknown): void {
    const model = text(modelId, 256);
    if (model) this.resolvedModel = this.endpoint === 'google-generate' ? googleModelId(model) : model;
    this.responseId(requestId);
  }

  normalizedResult(status: Status, usage: TokenUsage | null): void {
    this.normalizedUsage = usage;
    this.finish(status, undefined, true);
  }

  private metadata(value: Record<string, unknown>): void {
    if (this.endpoint === 'google-generate' || this.endpoint === 'google-embedding') {
      const model = text(value.modelVersion, 256);
      if (model) this.resolvedModel = googleModelId(model);
      this.responseId(value.responseId);
      this.serviceTier = googleServiceTier(value.usageMetadata) ?? this.serviceTier;
      if (this.endpoint === 'google-embedding') this.googleUsage = googleEmbeddingUsage(value);
      else if (value.usageMetadata != null) this.googleUsage = googleGenerationUsage(value.usageMetadata);
      return;
    }
    this.resolvedModel = text(value.model, 256) ?? this.resolvedModel;
    if (this.provider === 'openrouter') {
      this.responseId(value.id);
      this.routedProvider = text(value.provider, 128) ?? this.routedProvider;
      const cost = object(value.usage).cost;
      if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) this.reportedCostCredits = cost;
    }
    this.requestId ??= text(value._request_id, 256);
    this.serviceTier = text(value.service_tier ?? (this.provider === 'openrouter' ? value.serviceTier : undefined), 64) ??
      this.serviceTier;
    if (value.usage != null) this.usage = value.usage;
  }

  result(value: unknown): void {
    const response = object(value);
    this.metadata(response);
    const status = response.status;
    if (status === 'cancelled') this.finish('cancelled', undefined, true);
    else if (status === 'failed' || status === 'incomplete' || (this.provider === 'openrouter' && response.error != null))
      this.finish('error', response.error, true);
    else this.finish('success', undefined, true);
  }

  startStream(): void {
    this.streamed = true;
  }

  chunk(value: unknown): void {
    const chunk = object(value);
    if (this.endpoint === 'responses') {
      switch (chunk.type) {
        case 'response.created':
          this.metadata(object(chunk.response));
          return;
        case 'response.completed':
        case 'response.incomplete':
        case 'response.failed':
          this.result(chunk.response);
          return;
        case 'error':
          this.finish('error', chunk);
      }
    } else if (this.endpoint === 'messages') {
      // Messages exposes initial input and cache counts, then cumulative updates.
      if (chunk.type === 'message_start') this.metadata(object(chunk.message));
      if (chunk.type === 'message_delta') this.updateMessageUsage(chunk.usage);
      if (chunk.type === 'message_stop') this.finish('success', undefined, true);
      if (chunk.type === 'error') this.finish('error', chunk.error);
    } else {
      this.metadata(chunk);
      if (this.provider === 'openrouter' && chunk.error != null) this.finish('error', chunk.error, true);
    }
  }

  private updateMessageUsage(value: unknown): void {
    // Delta counts are cumulative. Copy only numeric accounting fields.
    const next = object(value);
    const previous = object(this.usage);
    const usage: Record<string, unknown> = { cache_creation: next.cache_creation ?? previous.cache_creation };
    for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
      const amount = count(next[key]) ?? count(previous[key]);
      if (amount !== undefined) usage[key] = amount;
    }
    this.usage = usage;
  }

  completed(): void {
    // OpenAI Responses and Anthropic Messages expect an explicit terminal event.
    const completed = this.endpoint === 'chat' || this.endpoint === 'google-generate';
    this.finish(completed ? 'success' : 'error', undefined, completed);
  }

  failed(reason: unknown): void {
    const error = object(reason);
    const cancelled = error.name === 'AbortError' || error.name === 'APIUserAbortError' ||
      error.name === 'APIRequestAbortedError';
    this.finish(cancelled ? 'cancelled' : 'error', reason);
  }

  finish(status: Status, reason?: unknown, useUsage = false): void {
    if (this.done) return;
    this.done = true;
    // Provider errors can contain request or response bodies. Copy only the
    // allowlisted error code, HTTP status, and provider request ID.
    const failure = object(reason);
    const code = text(failure.code ?? failure.type, 128);
    const safeCode = code && /^[A-Za-z0-9_.-]+$/.test(code) ? code : undefined;
    const httpStatus = count(failure.status ?? (this.provider === 'openrouter' ? failure.statusCode : undefined));
    const validStatus = httpStatus !== undefined && httpStatus >= 100 && httpStatus <= 599;
    const providerRequestId = this.requestId ?? text(failure.request_id, 256);
    let usage: TokenUsage | null = useUsage ? this.normalizedUsage ?? null : null;
    if (useUsage && this.normalizedUsage === undefined) {
      usage = this.endpoint === 'google-generate' || this.endpoint === 'google-embedding'
        ? this.googleUsage : this.provider === 'openrouter' ? openRouterUsage(this.usage) : readUsage(this.endpoint, this.usage);
    }
    const costEstimate = this.antseed && antseedCost(this.antseed, usage, this.streamed);
    this.record({
      ...this.context,
      id: randomUUID(),
      type: 'llm.request',
      provider: this.provider,
      endpointKind: this.endpoint,
      model: this.resolvedModel ?? this.requestedModel ?? 'unknown',
      ...(this.requestedModel ? { requestedModel: this.requestedModel } : {}),
      ...(this.resolvedModel ? { resolvedModel: this.resolvedModel } : {}),
      ...(this.routedProvider ? { routedProvider: this.routedProvider } : {}),
      ...(costEstimate ? { costEstimate } : {}),
      ...(this.reportedCostCredits !== undefined ? { reportedCostCredits: this.reportedCostCredits } : {}),
      occurredAt: this.occurredAt,
      durationMs: Math.round(Math.max(0, performance.now() - this.start)),
      status,
      usage,
      ...(providerRequestId ? { providerRequestId } : {}),
      ...(this.serviceTier ? { billing: { serviceTier: this.serviceTier } } : {}),
      ...(safeCode || validStatus ? { error: {
        ...(safeCode ? { code: safeCode } : {}),
        ...(validStatus ? { httpStatus } : {}),
      } } : {}),
    });
  }
}
