import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { APICallError } from '@ai-sdk/provider';
import type { LanguageModelV3, LanguageModelV3StreamPart, LanguageModelV3Usage } from '@ai-sdk/provider';
import { generateText, jsonSchema, stepCountIs, streamText, tool, wrapLanguageModel } from 'ai';
import { it } from 'vitest';
import { Brello, BudgetExceededError } from '../src/index.js';
import type { TelemetryEvent } from '../src/telemetry/event.js';

const key = 'brl_live_' + 'A'.repeat(43);
const usage: LanguageModelV3Usage = {
  inputTokens: { total: 12, noCache: 10, cacheRead: 2, cacheWrite: undefined },
  outputTokens: { total: 4, text: 3, reasoning: 1 },
};
const finishReason = { unified: 'stop', raw: 'stop' } as const;

function provider(overrides: Partial<LanguageModelV3> = {}): LanguageModelV3 {
  return {
    specificationVersion: 'v3',
    provider: 'openai.responses',
    modelId: 'gpt-5',
    supportedUrls: {},
    async doGenerate() {
      return {
        content: [{ type: 'text', text: 'private output' }], usage, finishReason, warnings: [],
        response: { id: 'req-1', modelId: 'gpt-5-snapshot' },
      };
    },
    async doStream() { throw new Error('Stream is not configured'); },
    ...overrides,
  };
}

function setup(extraConfig: Record<string, unknown> = {}) {
  const events: TelemetryEvent[] = [];
  const sdk = new Brello({ apiKey: key, options: {
    enabled: true, environment: 'live', fetch: async (input, init) => {
      if (String(input).endsWith('/config')) return Response.json({ data: {
        serverTime: '2026-12-15T00:00:00Z', refreshAfterSeconds: 30,
        collection: { endUserIdEnabled: true, attributesEnabled: true }, ...extraConfig,
      } });
      if (String(input).endsWith('/events')) events.push(...JSON.parse(String(init?.body)).events);
      return new Response(null, { status: 202 });
    },
  } });
  return { sdk, events };
}

it('tracks generateText with alias, usage and async context without content', async () => {
  const { sdk, events } = setup();
  const model = wrapLanguageModel({ model: provider(), middleware: sdk.aiSdkMiddleware({ feature: 'default' }) });
  const result = await sdk.withContext({ feature: 'summary', endUser: { id: 'customer-a' } }, async () => {
    await Promise.resolve();
    return generateText({ model, prompt: 'private prompt' });
  });
  await sdk.flush();

  assert.equal(result.text, 'private output');
  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event!.provider, 'openai');
  assert.equal(event!.requestedModel, 'gpt-5');
  assert.equal(event!.resolvedModel, 'gpt-5-snapshot');
  assert.equal(event!.feature, 'summary');
  assert.deepEqual(event!.endUser, { id: 'customer-a' });
  assert.deepEqual(event!.usage, { inputTokens: 12, outputTokens: 4, cacheReadInputTokens: 2, reasoningTokens: 1 });
  assert.doesNotMatch(JSON.stringify(event), /private prompt|private output/);
});

it('tracks streamText once with provider finish metadata and preserves chunks', async () => {
  const { sdk, events } = setup();
  const parts: LanguageModelV3StreamPart[] = [
    { type: 'response-metadata', id: 'req-2', modelId: 'gemini-snapshot' },
    { type: 'text-start', id: 'text' },
    { type: 'text-delta', id: 'text', delta: 'hello' },
    { type: 'text-end', id: 'text' },
    { type: 'finish', usage, finishReason },
  ];
  const model = wrapLanguageModel({
    model: provider({
      provider: 'google.generative-ai', modelId: 'gemini-demo',
      async doStream() {
        return { stream: new ReadableStream({
          start(controller) { for (const part of parts) controller.enqueue(part); controller.close(); },
        }) };
      },
    }),
    middleware: sdk.aiSdkMiddleware(),
  });
  const result = streamText({ model, prompt: 'hi' });
  assert.equal(await result.text, 'hello');
  await sdk.flush();
  assert.equal(events.length, 1);
  assert.equal(events[0]!.status, 'success');
  assert.equal(events[0]!.provider, 'google_ai_studio');
  assert.equal(events[0]!.resolvedModel, 'gemini-snapshot');
});

it('forwards stream cancellation and reports a provider error as-is', async () => {
  const { sdk, events } = setup();
  const failure = new Error('upstream failure');
  let cancelled: unknown;
  const model = wrapLanguageModel({
    model: provider({
      provider: 'anthropic.messages',
      async doGenerate() { throw failure; },
      async doStream() {
        return { stream: new ReadableStream({ cancel(reason) { cancelled = reason; } }) };
      },
    }),
    middleware: sdk.aiSdkMiddleware(),
  });
  const params = { prompt: [] };
  const { stream } = await model.doStream(params);
  await stream.cancel('stopped');
  await assert.rejects(async () => model.doGenerate(params), (error) => error === failure);
  await sdk.flush();
  assert.equal(cancelled, 'stopped');
  assert.deepEqual(events.map(({ status, usage }) => [status, usage]), [['cancelled', null], ['error', null]]);
});

it('uses the existing per-user block before a Vercel AI SDK model invocation', async () => {
  const token = createHmac('sha256', key).update(['brello:user-control:v1', 'id', '1', 'blocked'].join('\0')).digest('hex');
  const { sdk, events } = setup({ userRestrictions: [{
    token, blockId: '00000000-0000-4000-8000-000000000001', expiresAt: '2026-12-15T00:01:30Z',
  }] });
  const model = wrapLanguageModel({ model: provider(), middleware: sdk.aiSdkMiddleware() });
  await generateText({ model, prompt: 'warmup' });
  await sdk.flush();
  await assert.rejects(
    sdk.withContext({ endUser: { id: 'blocked' } }, () => generateText({ model, prompt: 'blocked', maxRetries: 0 })),
    (error) => error instanceof BudgetExceededError && error.scope === 'end_user',
  );
  await sdk.withContext({ endUser: { id: 'allowed' } }, () => generateText({ model, prompt: 'allowed' }));
  await sdk.flush();
  assert.equal(events.length, 2);
});

it('records retried model invocations and individual tool-loop steps', async () => {
  const { sdk, events } = setup();
  const base = provider();
  let calls = 0;
  const model = wrapLanguageModel({
    model: provider({
      async doGenerate(params) {
        calls++;
        if (calls === 1) throw new APICallError({
          message: 'temporary provider failure', url: 'https://example.test', requestBodyValues: {},
          statusCode: 503, isRetryable: true,
        });
        if (calls === 2) return {
          content: [{ type: 'tool-call', toolCallId: 'tool-1', toolName: 'lookup', input: '{}' }],
          usage, finishReason: { unified: 'tool-calls', raw: undefined }, warnings: [],
        };
        return base.doGenerate(params);
      },
    }),
    middleware: sdk.aiSdkMiddleware(),
  });
  const result = await sdk.withContext({ feature: 'tool-loop' }, () => generateText({
    model, prompt: 'use lookup', maxRetries: 1, stopWhen: stepCountIs(2),
    tools: { lookup: tool({ inputSchema: jsonSchema({ type: 'object' }), execute: async () => 'found' }) },
  }));
  await sdk.flush();
  assert.equal(result.text, 'private output');
  assert.equal(calls, 3);
  assert.deepEqual(events.map(({ status, feature }) => [status, feature]),
    [['error', 'tool-loop'], ['success', 'tool-loop'], ['success', 'tool-loop']]);
});

it('leaves usage unpriced when Anthropic cache write TTL is absent', async () => {
  const { sdk, events } = setup();
  const base = provider();
  const model = wrapLanguageModel({
    model: provider({
      provider: 'anthropic.messages', modelId: 'claude-demo',
      async doGenerate(params) {
        const result = await base.doGenerate(params);
        return { ...result, usage: {
          ...usage, inputTokens: { total: 12, noCache: 2, cacheRead: 2, cacheWrite: 8 },
        } };
      },
    }),
    middleware: sdk.aiSdkMiddleware(),
  });
  await generateText({ model, prompt: 'hi' });
  await sdk.flush();
  assert.equal(events.length, 1);
  assert.equal(events[0]!.usage, null);
});
