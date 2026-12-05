import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { profileFor } from '../src/runtime/agent-runtime.mjs';
import { createReadExecutor, runNativeSession } from '../src/runtime/native-session.mjs';

const names = ['first', 'second', 'third', 'fourth', 'fifth'];
const profile = profileFor('hydrogen');

function readCall(key, id = randomUUID()) {
  return {
    id,
    name: 'workspace_read',
    arguments: JSON.stringify({ key }),
  };
}

test('one model turn reads five different files concurrently, with five independent receipts', async () => {
  const files = new Map(names.map((name) => [name, randomUUID()]));
  const calls = names.map((name) => readCall(name));
  const events = [];
  let active = 0;
  let maximum = 0;
  let round = 0;

  const scope = {
    async read(key) {
      active += 1;
      maximum = Math.max(active, maximum);
      await new Promise((resolve) => setTimeout(resolve, 8));
      active -= 1;
      return files.get(key);
    },
  };

  const answer = await runNativeSession({
    initial: [{ role: 'user', content: 'Read the five files.' }],
    executor: createReadExecutor({ scope, profile, emit: (entry) => events.push(entry) }),
    async generate({ messages, tools }) {
      round += 1;
      if (round === 1) {
        assert.ok(tools.some((tool) => tool.name === 'workspace_read'));
        return { text: '', calls };
      }
      const receipts = messages.filter((message) => message.role === 'tool');
      assert.deepEqual(
        receipts.map((message) => message.tool_call_id),
        calls.map((call) => call.id),
      );
      const values = receipts.map((receipt) => JSON.parse(receipt.content).text);
      assert.deepEqual(values, [...files.values()]);
      return { text: values.join(' '), calls: [] };
    },
  });

  assert.equal(round, 2);
  assert.equal(maximum, 5);
  assert.equal(answer, [...files.values()].join(' '));
  for (const call of calls) {
    const operations = events.filter((event) => event.callId === call.id);
    assert.deepEqual(
      operations.map((event) => event.type),
      ['tool.start', 'file.read', 'tool.end'],
    );
  }
});

test('an identical call ID is idempotent, conflicting reuse never invokes the reader', async () => {
  let reads = 0;
  const executor = createReadExecutor({
    scope: { read: () => String(++reads) },
    profile,
  });
  const call = readCall('first');
  const original = await executor.execute([call]);
  assert.deepEqual(await executor.execute([call]), original);
  await assert.rejects(executor.execute([readCall('second', call.id)]));
  assert.equal(reads, 1);
});

test('a failed sibling returns its own failure and cannot suppress the other result', async () => {
  const executor = createReadExecutor({
    scope: {
      read(key) {
        if (key === 'missing') throw Error('internal detail');
        return 'found';
      },
    },
    profile,
  });

  const [missing, found] = await executor.execute([
    readCall('missing'),
    readCall('second'),
  ]);
  assert.equal(JSON.parse(missing.content).ok, false);
  assert.doesNotMatch(missing.content, /internal detail/);
  assert.equal(JSON.parse(found.content).text, 'found');
});
