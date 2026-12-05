import assert from 'node:assert/strict';
import test from 'node:test';
import { profileFor } from '../src/runtime/agent-runtime.mjs';
import { createReadExecutor } from '../src/runtime/native-session.mjs';

const createCall = (id) => ({
  id,
  name: 'artifact_create',
  arguments: JSON.stringify({
    filename: id + '.txt',
    format: 'txt',
    content: 'Only the document body.',
  }),
});

test('artifact writes are serial and keyed by call ID; plan tasks cannot invoke the writer', async () => {
  let active = 0;
  let peak = 0;
  let hits = 0;
  async function createArtifact(args, id) {
    hits += 1;
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 4));
    active -= 1;
    return { ok: true, fileId: id, filename: args.filename };
  }
  const exec = createReadExecutor({
    scope: {},
    profile: profileFor('hydrogen'),
    createArtifact,
  });
  assert.ok(exec.tools.some((tool) => tool.name === 'artifact_create'));
  const calls = ['one', 'two'].map(createCall);
  const results = await exec.execute(calls);
  assert.equal(peak, 1);
  assert.deepEqual(
    results.map((result) => JSON.parse(result.content).fileId),
    ['one', 'two'],
  );
  assert.deepEqual(await exec.execute(calls), results);
  const plan = createReadExecutor({
    scope: {},
    profile: profileFor('neon', { mode: 'plan' }),
    createArtifact,
  });
  assert.ok(!plan.tools.some((tool) => tool.name === 'artifact_create'));
  const denied = await plan.execute([createCall('denied')]);
  assert.equal(JSON.parse(denied[0].content).ok, false);
  assert.equal(hits, 2);
});
