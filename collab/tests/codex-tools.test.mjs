import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { profileFor } from '../src/runtime/agent-runtime.mjs';
import { codexText } from '../src/providers/codex-text.mjs';
import { createReadExecutor } from '../src/runtime/native-session.mjs';

const keys = ['alpha', 'bravo', 'charlie', 'delta', 'echo'].map((name) => name + '.txt');

test(
  'isolated Codex reads five independent fixtures using correlated dynamic callbacks',
  {
    skip: process.env.ROOM_LIVE_ACCEPTANCE !== '1',
    timeout: 180_000,
  },
  async () => {
    const signal = AbortSignal.timeout(165_000);
    const values = Object.freeze(
      Object.fromEntries(keys.map((key) => [key, randomUUID()])),
    );
    const reads = [];
    const events = [];
    const calls = [];
    const executor = createReadExecutor({
      scope: {
        read(key) {
          assert.ok(Object.hasOwn(values, key));
          reads.push(key);
          return values[key];
        },
      },
      profile: profileFor('codex'),
      signal,
      emit: (event) => events.push(event),
    });
    const recordingExecutor = {
      tools: executor.tools,
      async execute(batch) {
        calls.push(...batch);
        return executor.execute(batch);
      },
    };
    const answer = await codexText({
      signal,
      executor: recordingExecutor,
      prompt:
        'Call workspace_read once for each of these room-relative paths: ' +
        keys.join(', ') +
        '. Use no other tools. Return only the five retrieved text values, separated by a vertical bar, in the listed order.',
    });

    assert.deepEqual([...reads].sort(), [...keys].sort());
    assert.equal(calls.length, keys.length);
    assert.equal(new Set(calls.map((call) => call.id)).size, keys.length);
    assert.ok(calls.every((call) => call.name === 'workspace_read'));
    for (const call of calls) {
      const operations = events.filter((event) => event.callId === call.id);
      assert.deepEqual(
        operations.map((event) => event.type),
        ['tool.start', 'file.read', 'tool.end'],
      );
    }
    assert.ok(
      answer.trim() === keys.map((key) => values[key]).join('|'),
      'final text must match all five retrieved fixtures',
    );
  },
);
