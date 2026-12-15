import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { afterEach, it, vi } from 'vitest';
import { Brello, BudgetExceededError } from '../src/index.js';

it('blocks only the configured end user and retains existing provider behavior for other users', async () => {
  const key = 'brl_live_' + 'A'.repeat(43);
  const token = createHmac('sha256', key).update(['brello:user-control:v1', 'id', '1', 'customer-a'].join('\0')).digest('hex');
  const sdk = new Brello({ apiKey: key, options: {
    enabled: true, environment: 'live', fetch: async (input, init) => {
      if (String(input).endsWith('/config')) {
        assert.equal(new Headers(init?.headers).get('x-brello-user-controls'), '1');
        return Response.json({ data: {
          serverTime: '2026-12-15T00:00:00Z',
          refreshAfterSeconds: 30,
          collection: { endUserIdEnabled: true },
          userRestrictions: [{ token, expiresAt: '2026-12-15T00:01:30Z', blockId: '00000000-0000-4000-8000-000000000001' }],
        } });
      }
      return Response.json({}, { status: 202 });
    },
  }});
  const providerCalls: string[] = [];
  const client = sdk.wrap({ chat: { completions: { async create({ model }: { model: string }) {
    providerCalls.push(model);
    return { model, usage: { prompt_tokens: 1, completion_tokens: 1 } };
  } } } });
  const create = client.chat.completions.create;
  await create({ model: 'initial' });
  await sdk.flush();
  assert.throws(() => sdk.withContext({ endUser: { id: 'customer-a' } }, () => create({ model: 'blocked' })),
    (error) => error instanceof BudgetExceededError && error.scope === 'end_user');
  await sdk.withContext({ endUser: { id: 'customer-b' } }, () => create({ model: 'allowed' }));
  await sdk.flush();
  assert.deepEqual(providerCalls, ['initial', 'allowed']);
});


afterEach(() => vi.useRealTimers());

it('reports attempts once, keeps only a bounded lease through failures, and clears a released user', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const key = 'brl_live_' + 'A'.repeat(43);
  const blockId = '00000000-0000-4000-8000-000000000001';
  const token = createHmac('sha256', key).update(['brello:user-control:v1', 'id', '1', 'user'].join('\0')).digest('hex');
  const config = {
    serverTime: '2026-12-15T00:00:00Z',
    refreshAfterSeconds: 1,
    collection: { endUserIdEnabled: true },
    userRestrictions: [{ token, blockId, expiresAt: '2026-12-15T00:00:05Z' }],
  };
  const receipts: string[] = [];
  let result: 'block' | 'failed' | 'release' = 'block';
  const sdk = new Brello({ apiKey: key, options: {
    enabled: true, environment: 'live', fetch: async (input, init) => {
      if (!String(input).endsWith('/config')) return Response.json({}, { status: 202 });
      const receipt = new Headers(init?.headers).get('X-Brello-Control-Receipt');
      if (receipt) receipts.push(receipt);
      if (result === 'failed') return new Response(null, { status: 503 });
      return Response.json({ data: result === 'block' ? config : { ...config, userRestrictions: [] } });
    },
  } });
  const client = sdk.wrap({ responses: { async create({ model }: { model: string }) {
    return { model, usage: { input_tokens: 1, output_tokens: 1 } };
  } } }, { endUser: { id: 'user' } });
  const call = () => client.responses.create({ model: 'test' });
  await call();
  await sdk.flush();
  assert.throws(call, BudgetExceededError);
  assert.throws(call, BudgetExceededError);

  result = 'failed';
  await vi.advanceTimersByTimeAsync(1_300);
  assert.throws(call, BudgetExceededError);
  const first = JSON.parse(receipts[0]!);
  assert.deepEqual(first.entries, [{ blockId, count: 2 }]);
  await vi.advanceTimersByTimeAsync(4_000);
  await call(); // Expired lease fails open even though config still fails.

  result = 'block';
  await vi.advanceTimersByTimeAsync(31_000);
  assert.throws(call, BudgetExceededError);
  assert.equal(receipts[1], receipts[0]); // Failed response retries the same receipt.
  result = 'release';
  await vi.advanceTimersByTimeAsync(1_300);
  await call(); // Empty successful config clears the old lease immediately.
});
