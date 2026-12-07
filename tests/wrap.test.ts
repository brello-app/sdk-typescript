import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { HTTPClient, OpenRouter } from '@openrouter/sdk';
import OpenAI from 'openai';
import { describe, it } from 'vitest';
import { Brello } from '../src/index.js';

const apiKey = 'brl_test_' + 'A'.repeat(43);
const path = 'https://brello.example/v1';

class ApiPromise<T> implements PromiseLike<T> {
  constructor(private readonly load: () => T, private readonly raw: Response) {}

  then<A = T, B = never>(
    resolve?: ((value: T) => A | PromiseLike<A>) | null,
    reject?: ((error: unknown) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    return Promise.resolve().then(this.load).then(resolve, reject);
  }

  async withResponse() {
    return { data: this.load(), response: this.raw, request_id: 'req_example' };
  }

  async asResponse() {
    return this.raw;
  }
}

function setup(statuses: number[] = [], hashEndUserId = false) {
  const delivered: Record<string, unknown>[][] = [];
  const brello = new Brello({
    apiKey,
    options: {
      environment: 'staging',
      apiBaseUrl: path,
      hashEndUserId,
      fetch: async (input, init) => {
        assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer ' + apiKey);
        if (String(input) === path + '/config') return Response.json({
          data: {
            collection: { eventsEnabled: true, attributesEnabled: true, endUserIdEnabled: true },
            identity: { endUser: {
              algorithm: 'hmac-sha256', secretEncoding: 'base64url', keyVersion: '1',
              secret: 'B'.repeat(43), domain: 'brello:end-user:v1',
            } },
            refreshAfterSeconds: 60,
          },
        });
        assert.equal(String(input), path + '/events');
        const { schemaVersion, events } = JSON.parse(String(init?.body));
        assert.equal(schemaVersion, '1');
        delivered.push(events);
        return Response.json({ data: { rejectedCount: 0 } }, { status: statuses.shift() ?? 202 });
      },
    },
  });
  return { brello, delivered };
}

describe('Brello wrapping', () => {
  it('routes hosted traffic by default and honors self-hosted URL overrides', async () => {
    const previous = process.env.BRELLO_API_BASE_URL;
    try {
      for (const [envUrl, optionUrl, expected] of [
        [undefined, undefined, 'https://api.brello.app/v1'],
        ['', undefined, 'https://api.brello.app/v1'],
        ['https://self-hosted.example', undefined, 'https://self-hosted.example/v1'],
        ['https://self-hosted.example', 'http://localhost:8000/v1/', 'http://localhost:8000/v1'],
        ['invalid-self-hosted-url', undefined, undefined],
      ]) {
        if (envUrl === undefined) delete process.env.BRELLO_API_BASE_URL;
        else process.env.BRELLO_API_BASE_URL = envUrl;

        const urls: string[] = [];
        const brello = new Brello({
          apiKey,
          options: {
            apiBaseUrl: optionUrl,
            environment: 'test',
            enabled: true,
            fetch: async (input, init) => {
              urls.push(String(input));
              return Response.json({ data: {} }, { status: init?.method === 'GET' ? 200 : 202 });
            },
          },
        });
        const client = brello.wrap({ responses: {
          async create(params: { model: string }) { return { model: params.model }; },
        } });
        assert.deepEqual(await client.responses.create({ model: 'example' }), { model: 'example' });
        await brello.flush();
        assert.deepEqual(urls, expected ? [expected + '/config', expected + '/events'] : []);
      }
    } finally {
      if (previous === undefined) delete process.env.BRELLO_API_BASE_URL;
      else process.env.BRELLO_API_BASE_URL = previous;
    }
  });

  it('preserves API promises and untouched raw bodies while sending only event metadata', async () => {
    const { brello, delivered } = setup();
    const raw = new Response('raw-body', { headers: { 'x-request-id': 'req_openai' } });
    let reads = 0;
    const client = brello.wrap({
      responses: {
        model: 'gpt-resolved',
        create(params: { model: string; input: string }) {
          assert.equal(params.model, 'gpt');
          return new ApiPromise(() => {
            reads++;
            return {
              model: this.model,
              status: 'completed',
              get output() { throw new Error('The SDK must not inspect output'); },
              usage: {
                input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 4 },
                output_tokens_details: { reasoning_tokens: 2 },
              },
            };
          }, raw);
        },
      },
    });

    const rawCall = client.responses.create({ model: 'gpt', input: 'private prompt' });
    assert.ok(rawCall instanceof ApiPromise);
    assert.equal(await rawCall.asResponse(), raw);
    assert.equal(reads, 0);
    assert.equal(raw.bodyUsed, false);
    const result = await brello.withContext({ feature: 'summary', endUser: { id: 'u1' } }, () =>
      client.responses.create({ model: 'gpt', input: 'private prompt' }).withResponse());
    assert.equal(result.data.model, 'gpt-resolved');
    await brello.flush();
    assert.equal(delivered.flat().length, 2);
    assert.equal(delivered[0][0].usage, null);
    assert.equal(delivered[0][0].requestedModel, 'gpt');
    assert.equal(delivered[0][0].resolvedModel, undefined);
    assert.equal(delivered[0][1].requestedModel, 'gpt');
    assert.equal(delivered[0][1].resolvedModel, 'gpt-resolved');
    assert.equal(delivered[0][1].model, 'gpt-resolved');
    assert.equal(delivered[0][1].endpointKind, 'responses');
    assert.deepEqual(delivered[0][1].usage, { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 4 });
    assert.deepEqual(delivered[0][1].endUser, { id: 'u1' });
    assert.equal(delivered[0][1].providerRequestId, 'req_openai');
    assert.equal(JSON.stringify(delivered).includes('private prompt'), false);
  });

  it('combines Anthropic cumulative usage, preserves the stream helper and reports exactly once', async () => {
    const { brello, delivered } = setup([], true);
    const usage = {
      input_tokens: 15,
      output_tokens: 6,
      cache_read_input_tokens: 20,
      cache_creation_input_tokens: 5,
      cache_creation: { ephemeral_5m_input_tokens: 3, ephemeral_1h_input_tokens: 2 },
    };
    const chunks = [
      { type: 'message_start', message: { model: 'claude-example', usage: { ...usage, output_tokens: 1 } } },
      { type: 'message_delta', usage: { output_tokens: 4 } },
      { type: 'message_delta', usage: { output_tokens: 6 } },
      { type: 'message_stop' },
    ];
    class MessageStream extends EventEmitter {
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) {
          this.emit('streamEvent', chunk);
          yield chunk;
        }
        this.emit('end');
      }

      async finalMessage() { return { model: 'claude-example', usage }; }
    }
    const client = brello.wrap({ messages: { stream(params: { model: string }) {
      assert.equal(params.model, 'claude-example');
      return new MessageStream();
    } } });
    const stream = brello.withContext({ endUser: { id: 'jane', name: 'Staff' } }, () =>
      client.messages.stream({ model: 'claude-example' }));
    assert.ok(stream instanceof MessageStream);
    assert.equal(stream.on('other', () => {}), stream);
    const received = [];
    for await (const chunk of stream) received.push(chunk);
    assert.deepEqual(received, chunks);
    assert.equal((await stream.finalMessage()).usage.output_tokens, 6);
    await brello.flush();
    const [event] = delivered.flat();
    assert.equal(delivered.flat().length, 1);
    assert.deepEqual(event.usage, {
      inputTokens: 40, outputTokens: 6, cacheReadInputTokens: 20,
      cacheCreationInputTokens: { fiveMinutes: 3, oneHour: 2 },
    });
    assert.match(String((event.endUser as { idHash: string }).idHash), /^[a-f0-9]{64}$/);
    assert.equal(JSON.stringify(delivered).includes('jane'), false);
  });

  it('preserves errors and stream cancellation, and reuses UUIDs after a delivery failure', async () => {
    const { brello, delivered } = setup([429, 202]);
    const failure = Object.assign(new Error('private provider error text'), { status: 503, code: 'unavailable' });
    let closed = false;
    const client = brello.wrap({
      chat: {
        completions: {
          async create(params: { model: string; fail?: boolean }) {
            if (params.fail) throw failure;
            return (async function* () {
              try {
                yield { id: 'completion', model: 'gpt', choices: [] };
                yield { id: 'completion', model: 'gpt', choices: [] };
              } finally {
                closed = true;
              }
            })();
          },
        },
      },
    });
    await assert.rejects(brello.withContext({ logicalRequestId: 'operation', attemptIndex: 1, attemptKind: 'primary' },
      () => client.chat.completions.create({ model: 'gpt-primary', fail: true })),
    (error: unknown) => error === failure);
    const stream = await brello.withContext({ logicalRequestId: 'operation', attemptIndex: 2, attemptKind: 'fallback' },
      () => client.chat.completions.create({ model: 'gpt-backup' }));
    for await (const chunk of stream) {
      assert.equal(chunk.id, 'completion');
      break;
    }
    assert.equal(closed, true);
    await brello.flush(3_000);
    assert.deepEqual(delivered[0], delivered[1]);
    assert.deepEqual(delivered[0].map((e) => e.status), ['error', 'cancelled']);
    assert.deepEqual(delivered[0].map((e) => [e.logicalRequestId, e.attemptIndex, e.attemptKind]), [
      ['operation', 1, 'primary'], ['operation', 2, 'fallback'],
    ]);
    assert.equal(delivered[0][0].requestedModel, 'gpt-primary');
    assert.equal(delivered[0][0].resolvedModel, undefined);
    assert.equal(delivered[0][1].requestedModel, 'gpt-backup');
    assert.equal(delivered[0][1].resolvedModel, 'gpt');
    assert.equal(delivered[0][1].endpointKind, 'chat');
    assert.deepEqual(delivered[0][0].error, { code: 'unavailable', httpStatus: 503 });
    assert.equal(JSON.stringify(delivered).includes('private provider error text'), false);
  });

  it('keeps provider events deliverable when attempt metadata exceeds contract limits', async () => {
    const { brello, delivered } = setup();
    const client = brello.wrap({ embeddings: { async create(params: { model: string }) { return params; } } });
    const id = 'x'.repeat(128);
    for (const context of [
      { logicalRequestId: id, attemptIndex: 100, attemptKind: 'retry' },
      { logicalRequestId: id + 'x', attemptIndex: 1, attemptKind: 'primary' },
      { logicalRequestId: id, attemptIndex: 0, attemptKind: 'primary' },
      { logicalRequestId: id, attemptIndex: 2, attemptKind: 'primary' },
      { logicalRequestId: id, attemptIndex: 1, attemptKind: 'fallback' },
      { logicalRequestId: id, attemptIndex: 101, attemptKind: 'retry' },
    ] as const) {
      await brello.withContext(context, () => client.embeddings.create({ model: 'example' }));
    }
    await brello.flush();
    const events = delivered.flat();
    assert.deepEqual(events.map((event) => [
      event.logicalRequestId, event.attemptIndex, event.attemptKind, event.endpointKind,
    ]), [
      [id, 100, 'retry', 'embeddings'],
      [undefined, undefined, undefined, 'embeddings'],
      ...Array.from({ length: 4 }, () => [id, undefined, undefined, 'embeddings']),
    ]);
  });

  it('observes actual OpenRouter and OpenAI clients with the same OpenRouter event contract', async () => {
    const { brello, delivered } = setup();
    const response = {
      id: 'gen-router', model: 'openai/version', created: 1, system_fingerprint: null,
      provider: 'ExampleHost', choices: [],
      usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11, cost: 0 },
    };
    const chunk = { ...response, system_fingerprint: 'test', object: 'chat.completion.chunk' };
    const requests: string[] = [];
    function streamResponse(fail = false) {
      const last = fail ? { ...chunk, error: { code: 502, message: 'private provider text' } } : chunk;
      return new Response(`data: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`, {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    const native = brello.wrap(new OpenRouter({
      apiKey: 'test-key', retryConfig: { strategy: 'none' },
      httpClient: new HTTPClient({ fetcher: async (input) => {
        const request = input as Request;
        requests.push(new URL(request.url).pathname);
        const { stream, model } = await request.json();
        if (model === 'openrouter/no-cost') return Response.json({
          ...response, object: 'chat.completion',
          usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 },
        });
        return stream ? streamResponse(model === 'openrouter/error') :
          Response.json({ ...response, object: 'chat.completion' });
      } }),
    }), { provider: 'openrouter' });
    const compatible = brello.wrap(new OpenAI({
      apiKey: 'test-key', baseURL: 'https://openrouter.ai/api/v1', maxRetries: 0,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        requests.push(new URL(request.url).pathname);
        const { stream } = await request.json();
        return stream ? streamResponse() : Response.json({ ...response, object: 'chat.completion' });
      },
    }), { provider: 'openrouter' });

    const messages = [{ role: 'user' as const, content: 'private prompt' }];
    const model = 'openrouter/auto';
    assert.equal((await native.chat.send({ chatRequest: { model, messages, stream: false } })).id, 'gen-router');
    assert.equal((await compatible.chat.completions.create({ model, messages })).id, 'gen-router');
    for await (const value of await compatible.chat.completions.create({ model, messages, stream: true })) {
      assert.equal(value.id, 'gen-router');
    }
    for (const [requested, stop] of [[model, false], [model, true], ['openrouter/error', false]] as const) {
      const stream = await native.chat.send({ chatRequest: { model: requested, messages, stream: true } });
      for await (const value of stream) {
        assert.equal(value.id, 'gen-router');
        if (stop) break;
      }
    }
    await native.chat.send({ chatRequest: { model: 'openrouter/no-cost', messages, stream: false } });
    await brello.flush();

    const events = delivered.flat();
    assert.deepEqual(requests, Array.from({ length: 7 }, () => '/api/v1/chat/completions'));
    assert.deepEqual(events.map((event) => event.status),
      ['success', 'success', 'success', 'success', 'cancelled', 'error', 'success']);
    assert.equal(events[6].reportedCostCredits, undefined);
    assert.deepEqual(events[6].usage, { inputTokens: 8, outputTokens: 3 });
    for (const event of events.slice(0, 6)) {
      assert.equal(event.provider, 'openrouter');
      assert.equal(event.endpointKind, 'chat');
      assert.equal(event.model, 'openai/version');
      assert.equal(event.resolvedModel, 'openai/version');
      assert.equal(event.providerRequestId, 'gen-router');
      assert.equal(event.reportedCostCredits, 0);
    }
    assert.equal(events[0].requestedModel, model);
    assert.equal(events[1].routedProvider, 'ExampleHost');
    assert.deepEqual(events[3].usage, { inputTokens: 8, outputTokens: 3 });
    assert.doesNotMatch(JSON.stringify(events), /private prompt|private provider text|test-key/);
  });

  it('reads Antseed per-request cost from headers and prices streamed usage at the seller rates', async () => {
    const { brello, delivered } = setup();
    const peerId = '0x' + 'a'.repeat(40);
    const prices = {
      'x-antseed-peer-id': peerId,
      'x-antseed-input-usd-per-million': '2',
      'x-antseed-output-usd-per-million': '8',
      'x-antseed-cached-input-usd-per-million': '0.5',
    };
    const usage = { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200,
      prompt_tokens_details: { cached_tokens: 400 } };
    const completion = { id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: 'kimi-k2.6', choices: [], usage };
    const chunk = { ...completion, object: 'chat.completion.chunk' };
    const client = brello.wrap(new OpenAI({
      apiKey: 'test-key', baseURL: 'https://gateway.example/v1', maxRetries: 0,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const { stream, stream_options: options, model } = await request.json();
        if (model === 'unfunded') return Response.json({ error: { message: 'private provider text' } }, { status: 402 });
        const headers: Record<string, string> = { ...prices, 'x-antseed-request-id': 'req-' + model };
        if (model === 'free') headers['x-antseed-free-tier'] = 'covered';
        if (!stream) return Response.json(new URL(request.url).pathname.endsWith('/responses') ? {
          id: 'resp_1', object: 'response', model, status: 'completed', output: [],
          usage: { input_tokens: 10, output_tokens: 5 },
        } : completion, { headers: { ...headers, 'x-antseed-estimated-cost-usd': '0.000123' } });
        const last = options?.include_usage ? chunk : { ...chunk, usage: undefined };
        return new Response(`data: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`, {
          headers: { ...headers, 'Content-Type': 'text/event-stream' },
        });
      },
    }), { provider: 'antseed' });

    const messages = [{ role: 'user' as const, content: 'private prompt' }];
    const parsed = await client.chat.completions.create({ model: 'kimi-k2.6', messages });
    assert.equal(parsed.id, 'chatcmpl-1');
    for (const model of ['kimi-k2.6', 'free']) {
      const stream = await client.chat.completions.create({
        model, messages, stream: true, stream_options: { include_usage: true },
      });
      for await (const value of stream) assert.equal(value.id, 'chatcmpl-1');
    }
    for await (const value of await client.chat.completions.create({ model: 'no-usage', messages, stream: true }))
      assert.equal(value.id, 'chatcmpl-1');
    assert.equal((await client.responses.create({ model: 'responses-model', input: 'private prompt' })).id, 'resp_1');
    await assert.rejects(client.chat.completions.create({ model: 'unfunded', messages }), { status: 402 });
    await brello.flush();

    const events = delivered.flat();
    assert.deepEqual(events.map((event) => event.status), ['success', 'success', 'success', 'success', 'success', 'error']);
    assert.deepEqual(events.map((event) => event.endpointKind), ['chat', 'chat', 'chat', 'chat', 'responses', 'chat']);
    for (const event of events) assert.equal(event.provider, 'antseed');
    for (const event of events.slice(0, 5)) assert.equal(event.routedProvider, peerId);
    assert.deepEqual(events[0].costEstimate, { currency: 'USD', amount: '0.000123', source: 'antseed_response' });
    assert.equal(events[0].providerRequestId, 'req-kimi-k2.6');
    assert.deepEqual(events[0].usage, { inputTokens: 1000, outputTokens: 200, cacheReadInputTokens: 400 });
    // (600 fresh x $2 + 400 cached x $0.5 + 200 output x $8) per million tokens
    assert.deepEqual(events[1].costEstimate, { currency: 'USD', amount: '0.003', source: 'antseed_stream' });
    assert.deepEqual(events[2].costEstimate, { currency: 'USD', amount: '0', source: 'antseed_stream' });
    assert.equal(events[3].usage, null);
    assert.equal(events[3].costEstimate, undefined);
    assert.deepEqual(events[4].costEstimate, { currency: 'USD', amount: '0.000123', source: 'antseed_response' });
    assert.equal(events[4].providerRequestId, 'req-responses-model');
    assert.deepEqual(events[5].error, { httpStatus: 402 });
    assert.equal(events[5].costEstimate, undefined);
    assert.ok(events.every((event) => event.reportedCostCredits === undefined));
    assert.doesNotMatch(JSON.stringify(events), /private prompt|private provider text|test-key/);
  });

  it('prices Antseed Messages usage, including cache reads, and returns the parsed message unchanged', async () => {
    const { brello, delivered } = setup();
    const message = {
      id: 'msg_1', model: 'claude-compatible', type: 'message',
      usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 50 },
    };
    const raw = new Response('raw-body', { headers: {
      'x-antseed-request-id': 'req-messages',
      'x-antseed-estimated-cost-usd': '0.000465',
      'x-antseed-input-usd-per-million': '3',
      'x-antseed-output-usd-per-million': '15',
      'x-antseed-cached-input-usd-per-million': '0.3',
    } });
    const client = brello.wrap({ messages: {
      create(params: { model: string }) {
        assert.equal(params.model, 'claude-compatible');
        return new ApiPromise(() => message, raw);
      },
    } }, { provider: 'antseed' });

    assert.equal(await client.messages.create({ model: 'claude-compatible' }), message);
    await brello.flush();

    const [event] = delivered.flat();
    assert.equal(event.provider, 'antseed');
    assert.equal(event.endpointKind, 'messages');
    assert.equal(event.providerRequestId, 'req-messages');
    assert.deepEqual(event.usage, { inputTokens: 150, outputTokens: 10, cacheReadInputTokens: 50 });
    // (100 fresh x $3 + 50 cached x $0.3 + 10 output x $15) per million tokens
    assert.deepEqual(event.costEstimate, { currency: 'USD', amount: '0.000465', source: 'antseed_response' });
  });

  it('distinguishes both Google backends and sends only generation metadata', async () => {
    const { brello, delivered } = setup();
    let contentReads = 0;
    const response = {
      responseId: 'google-response',
      modelVersion: 'models/gemini-example',
      usageMetadata: {
        promptTokenCount: 20, cachedContentTokenCount: 7, toolUsePromptTokenCount: 3,
        candidatesTokenCount: 4, thoughtsTokenCount: 2, totalTokenCount: 29,
      },
      get candidates() { contentReads++; return ['private output']; },
    };
    class Models {
      #response = response;
      async generateContent(params: { model: string; contents?: string }) {
        assert.equal(params.model, 'gemini-example');
        return this.#response;
      }
      async countTokens() { return 50; }
    }
    const original = { models: new Models() };
    const studio = brello.wrap(original, { provider: 'google_ai_studio' });
    const vertex = brello.wrap(original, { provider: 'google_vertex_ai' });
    const unconfigured = brello.wrap(original);
    assert.equal(studio.models instanceof Models, true);
    assert.equal(await studio.models.countTokens(), 50);
    assert.equal(await unconfigured.models.generateContent({ model: 'gemini-example' }), response);
    assert.equal(await brello.withContext({ feature: 'summary' }, () =>
      studio.models.generateContent({
        model: 'gemini-example',
        get contents() { contentReads++; return 'private prompt'; },
      })), response);
    await vertex.models.generateContent({ model: 'gemini-example' });
    await brello.flush();

    const events = delivered.flat();
    assert.deepEqual(events.map((event) => event.provider), ['google_ai_studio', 'google_vertex_ai']);
    assert.equal(events[0].feature, 'summary');
    assert.equal(events[0].model, 'gemini-example');
    assert.equal(events[0].requestedModel, 'gemini-example');
    assert.equal(events[0].resolvedModel, 'gemini-example');
    assert.equal(events[0].endpointKind, 'google-generate');
    assert.equal(events[0].providerRequestId, 'google-response');
    assert.deepEqual(events[0].usage, { inputTokens: 23, outputTokens: 6, cacheReadInputTokens: 7 });
    assert.equal(contentReads, 0);
    assert.doesNotMatch(JSON.stringify(events), /private (prompt|output)/);
  });

  it('records Google streams once, after the application consumes or closes them', async () => {
    const { brello, delivered } = setup();
    const failure = Object.assign(new Error('private stream error'), { status: 503 });
    let advances = 0;
    let closures = 0;
    const vertex = brello.wrap({
      models: {
        async generateContentStream(params: { model: string; fail?: boolean; omitUsage?: boolean }) {
          return (async function* () {
            try {
              advances++;
              yield { responseId: 'stream-id', usageMetadata: params.omitUsage ? undefined : {
                promptTokenCount: 8, candidatesTokenCount: 2, totalTokenCount: 10,
              } };
              if (params.fail) throw failure;
              yield { usageMetadata: params.omitUsage ? undefined : {
                promptTokenCount: 8, candidatesTokenCount: 5, totalTokenCount: 13,
                trafficType: 'PROVISIONED_THROUGHPUT',
              } };
              yield {};
            } finally {
              closures++;
            }
          })();
        },
      },
    }, { provider: 'google_vertex_ai' });
    const model = 'projects/example/locations/global/publishers/google/models/gemini-example';
    const stream = await vertex.models.generateContentStream({ model });
    assert.equal(advances, 0);
    await stream.next();
    for await (const chunk of stream) assert.ok(chunk);
    assert.equal((await stream.next()).done, true);
    for await (const chunk of await vertex.models.generateContentStream({ model })) {
      assert.ok(chunk);
      break;
    }
    const broken = await vertex.models.generateContentStream({ model, fail: true });
    await broken.next();
    await assert.rejects(broken.next(), (error: unknown) => error === failure);
    const missing = await vertex.models.generateContentStream({ model, omitUsage: true });
    for await (const chunk of missing) assert.ok(chunk);
    assert.equal(closures, 4);
    await brello.flush();

    const events = delivered.flat();
    assert.deepEqual(events.map((event) => event.status), ['success', 'cancelled', 'error', 'success']);
    assert.equal(events[0].model, 'gemini-example');
    assert.equal(events[0].providerRequestId, 'stream-id');
    assert.deepEqual(events[0].usage, { inputTokens: 8, outputTokens: 5 });
    assert.deepEqual(events[0].billing, { serviceTier: 'provisioned_throughput' });
    assert.equal(events[1].usage, null);
    assert.deepEqual(events[2].error, { httpStatus: 503 });
    assert.equal(events[3].usage, null);
    assert.doesNotMatch(JSON.stringify(events), /private stream error/);
  });

  it('uses reported Google embedding counts and preserves unknown usage', async () => {
    const { brello, delivered } = setup();
    let vectorReads = 0;
    const embedding = {
      statistics: { tokenCount: 9 },
      get values() { vectorReads++; return [0.25]; },
    };
    const cases = [
      { usageMetadata: { promptTokenCount: 6 }, embeddings: [embedding] },
      { embeddings: [embedding, { statistics: { tokenCount: 4 } }] },
      { embeddings: [embedding, {}] },
    ];
    const original = { models: { async embedContent(params: { model: string; index: number }) {
      return cases[params.index];
    } } };
    const studio = brello.wrap(original, { provider: 'google_ai_studio' });
    const vertex = brello.wrap(original, { provider: 'google_vertex_ai' });
    const model = 'gemini-embedding-example';
    assert.equal(await studio.models.embedContent({ model, index: 0 }), cases[0]);
    assert.equal(await vertex.models.embedContent({ model, index: 1 }), cases[1]);
    assert.equal(await vertex.models.embedContent({ model, index: 2 }), cases[2]);
    await brello.flush();
    assert.deepEqual(delivered.flat().map((event) => event.usage), [
      { inputTokens: 6, outputTokens: 0 },
      { inputTokens: 13, outputTokens: 0 },
      null,
    ]);
    assert.equal(vectorReads, 0);
  });
});

