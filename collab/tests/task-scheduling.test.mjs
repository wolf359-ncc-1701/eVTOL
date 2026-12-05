import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

test('readers overlap, an approved native writer waits and later readers cannot overtake it', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'task-schedule-'));
  process.env.COLLAB_DATA = dir;
  process.env.COLLAB_NATIVE_CODEX = '1';
  const { db, message } = await import('../src/server/store.mjs');
  const { queue, claim, cancel, context } = await import('../src/runtime/jobs.mjs');
  const ask = (agent, options = {}) => {
    const source = message('general', '主持人', 'read material for ' + agent);
    return queue(
      'general',
      agent,
      '主持人',
      'read material',
      null,
      source,
      null,
      options,
    );
  };
  try {
    const first = ask('hydrogen');
    const second = ask('neon');
    const reader = claim('hydrogen');
    assert.equal(reader.id, first);
    assert.equal(claim('neon')?.id, second);
    message('general', 'neon', 'UNRELATED_LATER_RESULT', 'result');
    assert.doesNotMatch(
      JSON.stringify(context(reader).history),
      /UNRELATED_LATER_RESULT/,
    );
    const { upload } = await import('../src/server/attachments.mjs');
    const { workspace } = await import('../src/server/store.mjs');
    workspace('general');
    upload(
      { name: 'neon' },
      'general',
      'later-file.txt',
      Buffer.from('later content'),
      null,
      null,
    );
    assert.doesNotMatch(JSON.stringify(context(reader).files), /later-file/);
    const { agentSpace } = await import('../src/runtime/agent-space.mjs');
    const scope = await agentSpace(reader);
    assert.doesNotMatch(await scope.list('inputs/'), /later-file/);
    const writer = ask('codex');
    const later = ask('carbon');
    assert.equal(claim('codex'), null);
    assert.equal(claim('carbon'), null);
    cancel(first);
    cancel(second);
    assert.equal(claim('carbon'), null);
    assert.equal(claim('codex')?.id, writer);
    assert.equal(claim('carbon'), null);
    cancel(writer);
    assert.equal(claim('carbon')?.id, later);
    const planner = ask('codex', { mode: 'plan' });
    assert.equal(claim('codex')?.id, planner);
  } finally {
    db.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
