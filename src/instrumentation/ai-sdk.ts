import type {
  LanguageModelV3, LanguageModelV3Middleware, LanguageModelV3StreamPart, LanguageModelV3Usage,
} from '@ai-sdk/provider';
import type { EndpointKind, EventContext, Provider, TokenUsage } from '../telemetry/event.js';
import { count, text } from '../telemetry/metadata.js';
import { Observation, type RecordEvent } from './observation.js';
import { readUsage } from './provider-usage.js';
import { observe } from './proxy.js';

function providerRoute(provider: string): [Provider, EndpointKind] | undefined {
  switch (provider) {
    case 'openai.responses': return ['openai', 'responses'];
    case 'openai.chat': return ['openai', 'chat'];
    case 'anthropic.messages': return ['anthropic', 'messages'];
    case 'google.generative-ai': return ['google_ai_studio', 'google-generate'];
  }
}

function normalizedUsage(endpoint: EndpointKind, usage: LanguageModelV3Usage): TokenUsage | null {
  const inputTokens = count(usage.inputTokens.total);
  const outputTokens = count(usage.outputTokens.total);
  const cached = count(usage.inputTokens.cacheRead);
  const reasoning = count(usage.outputTokens.reasoning);
  const cacheWrite = count(usage.inputTokens.cacheWrite);
  if (inputTokens === undefined || outputTokens === undefined ||
      (cached ?? 0) > inputTokens || (reasoning ?? 0) > outputTokens) return null;

  // Anthropic cache writes have different prices by TTL. Keep usage unpriced
  // when the adapter supplies a total without the raw TTL breakdown.
  const rawUsage = endpoint === 'messages' ? readUsage('messages', usage.raw) : null;
  if (cacheWrite) {
    const creation = rawUsage?.cacheCreationInputTokens;
    if (!creation || (creation.fiveMinutes ?? 0) + (creation.oneHour ?? 0) !== cacheWrite ||
        cacheWrite + (cached ?? 0) > inputTokens) return null;
  }
  return {
    inputTokens,
    outputTokens,
    ...(cached !== undefined ? { cacheReadInputTokens: cached } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
    ...(cacheWrite && rawUsage?.cacheCreationInputTokens
      ? { cacheCreationInputTokens: rawUsage.cacheCreationInputTokens } : {}),
  };
}

function watchAiStream(
  source: ReadableStream<LanguageModelV3StreamPart>,
  observation: Observation,
  signal?: AbortSignal,
): ReadableStream<LanguageModelV3StreamPart> {
  const reader = source.getReader();
  let cancelled = false;
  const abort = () => observe(() => observation.finish('cancelled'), undefined);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();

  function cleanup() {
    signal?.removeEventListener('abort', abort);
    reader.releaseLock();
  }

  return new ReadableStream({
    async pull(controller) {
      try {
        const part = await reader.read();
        if (cancelled) return;
        if (part.done) {
          observe(() => observation.finish(signal?.aborted ? 'cancelled' : 'error'), undefined);
          controller.close();
          cleanup();
          return;
        }
        observe(() => {
          switch (part.value.type) {
            case 'response-metadata':
              observation.modelResponse(part.value.modelId, part.value.id);
              break;
            case 'finish':
              observation.normalizedResult(part.value.finishReason.unified === 'error' ? 'error' : 'success',
                normalizedUsage(observation.endpoint, part.value.usage));
              signal?.removeEventListener('abort', abort);
              break;
            case 'error':
              observation.failed(part.value.error);
              signal?.removeEventListener('abort', abort);
              break;
          }
        }, undefined);
        controller.enqueue(part.value);
      } catch (error) {
        if (cancelled) return;
        observe(() => observation.failed(error), undefined);
        controller.error(error);
        cleanup();
      }
    },
    async cancel(reason) {
      cancelled = true;
      abort();
      try { await reader.cancel(reason); }
      finally { cleanup(); }
    },
  }, { highWaterMark: 0 });
}

export function createAiSdkMiddleware(
  context: () => EventContext,
  record: RecordEvent,
  beforeCall: (user?: EventContext['endUser']) => void,
): LanguageModelV3Middleware {
  function start(model: LanguageModelV3) {
    const route = providerRoute(model.provider);
    if (!route) return undefined;
    const current = observe(context, {});
    beforeCall(current.endUser);
    return new Observation(route[1], route[0], text(model.modelId, 256), current, record);
  }

  return {
    specificationVersion: 'v3',
    async wrapGenerate({ doGenerate, model, params }) {
      const observation = start(model);
      if (!observation) return doGenerate();
      try {
        const result = await doGenerate();
        observe(() => {
          observation.modelResponse(result.response?.modelId, result.response?.id);
          observation.normalizedResult(result.finishReason.unified === 'error' ? 'error' : 'success',
            normalizedUsage(observation.endpoint, result.usage));
        }, undefined);
        return result;
      } catch (error) {
        observe(() => params.abortSignal?.aborted ? observation.finish('cancelled') : observation.failed(error), undefined);
        throw error;
      }
    },
    async wrapStream({ doStream, model, params }) {
      const observation = start(model);
      if (!observation) return doStream();
      try {
        const result = await doStream();
        return observe(() => ({ ...result, stream: watchAiStream(result.stream, observation, params.abortSignal) }), result);
      } catch (error) {
        observe(() => params.abortSignal?.aborted ? observation.finish('cancelled') : observation.failed(error), undefined);
        throw error;
      }
    },
  };
}
