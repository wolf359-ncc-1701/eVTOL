import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import net from 'node:net';
import { createMetricsReader } from '../src/server/metrics.mjs';

test('a restart recovers both built-ins and preserves the running external task', async () => {
  const data = await mkdtemp(join(tmpdir(), 'claude-restart-'));
  process.env.COLLAB_DATA = data;
  const { db, account } = await import('../src/server/store.mjs');
  const reservation = net.createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const base = 'http://127.0.0.1:' + port;
  let child;
  let stopped;
  try {
    for (const agent of ['opus', 'sonnet', 'other-worker']) {
      db.prepare(
        'INSERT INTO tasks(id,thread,agent,status,heartbeat) VALUES(?,?,?,?,?)',
      ).run(agent + '-restart', 'general', agent, 'running', Date.now());
    }
    const collisionToken = account('Opus', 'worker');
    child = spawn(
      process.execPath,
      [fileURLToPath(new URL('../server.mjs', import.meta.url))],
      {
        env: { ...process.env, COLLAB_DATA: data, PORT: String(port) },
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    stopped = once(child, 'exit');
    for (let trial = 0; trial < 100; trial++) {
      if (
        await fetch(base + '/health')
          .then((response) => response.ok)
          .catch(() => false)
      )
        break;
      await delay(50);
    }
    const state = await fetch(base + '/api/state', {
      headers: {
        Authorization:
          'Bearer ' + (await readFile(join(data, 'owner.key'), 'utf8')).trim(),
      },
    }).then((r) => r.json());
    const owner = state.members.find((member) => member.role === 'owner');
    for (const agent of ['opus', 'sonnet']) {
      assert.ok(owner.agents.includes(agent));
      assert.equal(
        db.prepare('SELECT status FROM tasks WHERE id=?').get(agent + '-restart').status,
        'interrupted',
      );
    }
    assert.equal(
      db.prepare('SELECT status FROM tasks WHERE id=?').get('other-worker-restart')
        .status,
      'running',
    );
    const rejected = await fetch(base + '/api/worker/claim', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + collisionToken },
      body: '{}',
    });
    assert.equal(rejected.status, 403);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    if (stopped) await stopped;
    db.close();
    await rm(data, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('context usage uses the configured Claude model and its reported capacity', async () => {
  const read = createMetricsReader({
    models: async () => ({
      models: [
        { id: 'claude-opus-5-5', context_length: 30000 },
        { id: 'claude-sonnet-5-5', context_length: 20000 },
      ],
    }),
  });
  for (const [agent, window] of [
    ['opus', 30000],
    ['sonnet', 20000],
  ]) {
    const metrics = await read({ agent, owner: false });
    assert.equal(metrics.context.model, 'claude-' + agent + '-5-5');
    assert.equal(metrics.context.window, window);
    const withUsage = await read({
      agent,
      usage: { agent, model: metrics.context.model + '-low', contextTokens: 1000 },
    });
    assert.equal(withUsage.context.window, window);
    assert.equal(withUsage.context.tokens, 1000);
  }
});
