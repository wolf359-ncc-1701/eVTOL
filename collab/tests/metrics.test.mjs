import test from 'node:test';
import assert from 'node:assert/strict';
import { createMetricsReader } from '../src/server/metrics.mjs';

const limits = {
  accountId: 'private-id',
  rateLimits: {
    primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1800000000 },
    secondary: null,
    credits: { balance: 'private-balance' },
  },
};
const models = { models: [{ id: 'gemini-4-neon', context_length: 1000 }] };
const group = (n) => ({
  email: 'private@example.com',
  quota_groups: [
    {
      display_name: 'Gemini Models',
      buckets: [
        { window: '5h', remaining_percent: n, reset_time: '2027-01-01T00:00:00Z' },
      ],
    },
  ],
});
const snapshot = {
  generated_at: '2026-12-04T12:00:00Z',
  models,
  usage: { window: '7d', summary: { requests: 12, total_tokens: 500 } },
  quota: { accounts: [group(10), group(70), { ...group(0), is_forbidden: true }] },
};
test('owner reads are deduplicated and project only aggregate fields', async () => {
  let a = 0,
    c = 0;
  const read = createMetricsReader({
    codex: async () => {
      c++;
      return limits;
    },
    snapshot: async () => {
      a++;
      return snapshot;
    },
    models: async () => models,
  });
  const opts = {
    owner: true,
    agent: 'neon',
    usage: {
      agent: 'neon',
      model: 'gemini-4-neon-high',
      inputTokens: 900,
      contextTokens: 10,
    },
  };
  const [x, y] = await Promise.all([read(opts), read(opts)]);
  assert.deepEqual(x, y);
  assert.equal(c, 1);
  assert.equal(a, 1);
  assert.equal(x.codex.windows[0].remainingPercent, 75);
  assert.equal(x.agy.totalTokens, 500);
  assert.equal(x.agy.windows[0].remainingMin, 10);
  assert.equal(x.agy.windows[0].remainingMax, 70);
  assert.equal(x.context.window, 1000);
  assert.equal(x.context.percent, 1);
  assert.equal(x.context.inputTokens, 900);
  assert.doesNotMatch(JSON.stringify(x), /private|example\.com/);
});
test('member requests do not query or disclose account-wide sources, even with a warmed owner cache', async () => {
  let a = 0,
    c = 0;
  const read = createMetricsReader({
    codex: async () => {
      c++;
      return limits;
    },
    snapshot: async () => {
      a++;
      return snapshot;
    },
    models: async () => models,
  });
  await read({ owner: true });
  const out = await read({
    owner: 'true',
    agent: 'codex',
    usage: { inputTokens: 3000, contextWindow: 7000 },
  });
  assert.equal(c, 1);
  assert.equal(a, 1);
  assert.equal(out.codex.status, 'restricted');
  assert.deepEqual(out.codex.windows, []);
  assert.equal(out.agy.totalTokens, null);
  assert.equal(out.context.source, 'unknown');
  assert.equal(out.context.tokens, null);
});
test('runtime failures stay independent, estimates explicit and no fabricated progress', async () => {
  const fail = async () => {
    throw Error('private-host-details');
  };
  const read = createMetricsReader({ codex: fail, snapshot: fail, models: fail });
  let result = await read({
    owner: true,
    agent: 'codex',
    usage: { estimatedContextTokens: 80, outputTokens: 3 },
  });
  assert.equal(result.codex.status, 'unavailable');
  assert.equal(result.agy.status, 'unavailable');
  assert.equal(result.context.source, 'estimated');
  assert.equal(result.context.percent, null);
  result = await read({
    owner: false,
    agent: 'codex',
    usage: { contextTokens: 0, estimatedContextTokens: 80, contextWindow: 100 },
  });
  assert.equal(result.context.source, 'reported');
  assert.equal(result.context.percent, 0);
});
test('negative cache expires and malformed snapshots cannot expose secrets as labels', async () => {
  let time = 1_800_000_000_000,
    calls = 0;
  const read = createMetricsReader({
    now: () => time,
    codex: async () => {
      if (!calls++) throw Error('secret');
      return limits;
    },
    snapshot: async () => ({
      usage: {},
      quota: {
        accounts: [
          {
            quota_groups: [
              {
                display_name: 'secret',
                buckets: [{ window: '5h', remaining_percent: 42 }],
              },
            ],
          },
        ],
      },
    }),
  });
  let x = await read({ owner: true });
  assert.equal(x.codex.status, 'unavailable');
  assert.equal(x.agy.status, 'unavailable');
  time += 5000;
  x = await read({ owner: true });
  assert.equal(calls, 1);
  time += 6000;
  x = await read({ owner: true });
  assert.equal(calls, 2);
  assert.equal(x.codex.status, 'ok');
  assert.doesNotMatch(JSON.stringify(x), /secret/);
});
test('account-independent member context respects the selected agent', async () => {
  const read = createMetricsReader({ models: async () => models });
  const x = await read({
    owner: false,
    agent: 'neon',
    usage: { agent: 'codex', contextTokens: 250, model: 'gpt-6', inputTokens: 500 },
  });
  assert.equal(x.context.window, 1000);
  assert.equal(x.context.source, 'unknown');
  assert.equal(x.context.inputTokens, null);
});
