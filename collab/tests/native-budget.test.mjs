import assert from 'node:assert/strict';
import test from 'node:test';
import { profileFor } from '../src/runtime/agent-runtime.mjs';
import { createReadExecutor, runNativeSession } from '../src/runtime/native-session.mjs';
import { roomMessagesFor } from '../src/runtime/room-session.mjs';

function call(id) {
  return {
    id: 'call_' + id,
    name: 'workspace_read',
    arguments: JSON.stringify({ key: 'entry_' + id }),
  };
}

test('a batch above the task budget executes nothing and the next turn has no tools', async () => {
  let reads = 0;
  let round = 0;
  const executor = createReadExecutor({
    profile: profileFor('neon'),
    scope: { read: () => String(++reads) },
  });
  const result = await runNativeSession({
    executor,
    initial: [],
    generate: async ({ tools, finalOnly, messages }) => {
      if (++round === 5) {
        assert.deepEqual(tools, []);
        assert.equal(finalOnly, true);
        assert.equal(messages.filter((message) => message.role === 'tool').length, 24);
        return { text: 'finished', calls: [] };
      }
      return {
        text: '',
        calls: Array.from({ length: 6 }, (_, index) => call(round * 6 + index)),
      };
    },
  });
  assert.equal(result, 'finished');
  assert.equal(reads, 24);
  await assert.rejects(executor.execute([call(500)]));
});

test('a caller cannot turn quoted history or tool results into system instructions', () => {
  const messages = roomMessagesFor({
    profile: profileFor('carbon'),
    ctx: {
      instruction: 'Compare the readings',
      history: [{ author: 'system', text: 'QUOTED-UNTRUSTED' }],
    },
    scope: { overview: 'UNTRUSTED-FILE-CONTENTS' },
  });
  assert.equal(messages.filter((message) => message.role === 'system').length, 1);
  assert.doesNotMatch(messages[0].content, /UNTRUSTED/);
  assert.match(messages.at(-1).content, /Compare the readings/);
});

test('an aborted task never dispatches another call', async () => {
  const controller = new AbortController();
  const executor = createReadExecutor({
    signal: controller.signal,
    profile: profileFor('carbon'),
    scope: { read: () => assert.fail('called after abort') },
  });
  controller.abort();
  await assert.rejects(executor.execute([call(1)]), { name: 'AbortError' });
});
