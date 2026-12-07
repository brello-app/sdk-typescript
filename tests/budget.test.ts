import assert from 'node:assert/strict';
import { afterEach, it, vi } from 'vitest';
import { Brello, BudgetExceededError } from '../src/index.js';

const serverTime = '2026-12-07T23:59:55.000Z';
const midnight = '2026-12-08T00:00:00.000Z';
const blocked = {
  serverTime,
  refreshAfterSeconds: 1,
  budget: { state: 'blocked', reason: 'daily_budget_exceeded', expiresAt: '2026-12-08T00:01:00.000Z' },
};

afterEach(() => vi.useRealTimers());

function fixture(fetchConfig: () => Promise<Response> | Response) {
  let configCalls = 0;
  const events: unknown[] = [];
  const sdk = new Brello({
    apiKey: 'brl_live_' + 'A'.repeat(43),
    options: { enabled: true, environment: 'live', fetch: async (input, init) => {
      if (String(input).endsWith('/config')) {
        configCalls++;
        return fetchConfig();
      }
      events.push(...JSON.parse(String(init?.body)).events);
      return Response.json({}, { status: 202 });
    } },
  });
  let providerCalls = 0;
  const client = sdk.wrap({ chat: { completions: {
    async create({ model, stream }: { model: string; stream?: boolean }) {
      providerCalls++;
      const response = { model, usage: { prompt_tokens: 2, completion_tokens: 1 } };
      return stream ? (async function* () { yield response; })() : response;
    },
  } } });
  return { sdk, create: client.chat.completions.create, events, configCalls: () => configCalls,
    providerCalls: () => providerCalls };
}

it('starts one background refresh, blocks new attempts, and lets an open stream finish', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  let resolveConfig!: (response: Response) => void;
  let reply: Promise<Response> | Response = new Promise((resolve) => { resolveConfig = resolve; });
  const { create, sdk, events, configCalls, providerCalls } = fixture(() => reply);
  const stream = await create({ model: 'model', stream: true });
  await create({ model: 'model' });
  assert.equal(configCalls(), 1);
  resolveConfig(Response.json({ data: blocked }));
  // Wait for the shared config read by flushing the first completed call.
  await sdk.flush();

  assert.throws(() => create({ model: 'model', stream: true }), (error) =>
    error instanceof BudgetExceededError && error.code === 'BRELLO_BUDGET_EXCEEDED' && error.expiresAt === midnight);
  assert.throws(() => sdk.withContext({ logicalRequestId: 'turn', attemptIndex: 2, attemptKind: 'fallback' },
    () => create({ model: 'backup' })), BudgetExceededError);
  assert.equal(providerCalls(), 2);
  assert.equal(events.length, 1);
  assert.ok(Symbol.asyncIterator in stream);
  for await (const chunk of stream) assert.equal(chunk.model, 'model');
  await sdk.flush();
  assert.equal(events.length, 2);

  reply = Response.json({ data: { collection: {} } }); // older server
  await vi.advanceTimersByTimeAsync(2_000);
  await create({ model: 'model' });
  assert.equal(providerCalls(), 3);
});

it('refreshes an active budget in the background and expires it at UTC midnight after a refresh failure', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  let reply = Response.json({ data: blocked });
  const { create, configCalls, providerCalls } = fixture(() => reply);
  await create({ model: 'model' });
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(configCalls(), 1);
  assert.throws(() => create({ model: 'model' }), BudgetExceededError);

  reply = new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
  await vi.advanceTimersByTimeAsync(1_200);
  assert.equal(configCalls(), 2);
  await vi.advanceTimersByTimeAsync(3_700);
  assert.throws(() => create({ model: 'model' }), BudgetExceededError);
  await vi.advanceTimersByTimeAsync(100);
  await create({ model: 'model' });
  assert.equal(configCalls(), 2);
  assert.equal(providerCalls(), 2);
});
