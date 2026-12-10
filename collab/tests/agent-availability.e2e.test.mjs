import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import test from 'node:test';

test('disabled agents disappear, cannot receive work, and preserve history and Codex', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'disabled-agents-'));
  const names = ['neon', 'hydrogen', 'carbon', 'opus', 'sonnet'];
  await writeFile(path.join(directory, 'disabled-agents.json'), JSON.stringify(names));
  process.env.COLLAB_DATA = directory;
  const { db, message } = await import('../src/server/store.mjs');
  const history = message('general', 'hydrogen', '历史模型回复', 'result', 'legacy-history');
  db.prepare("INSERT INTO tasks(id,thread,agent,status,heartbeat) VALUES(?,?,?,?,?)")
    .run('old-queued', 'general', 'hydrogen', 'queued', Date.now());
  db.prepare("INSERT INTO tasks(id,thread,agent,status,heartbeat) VALUES(?,?,?,?,?)")
    .run('old-running', 'general', 'neon', 'running', Date.now());
  db.close();
  const reservation = net.createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, [fileURLToPath(new URL('../server.mjs', import.meta.url))], {
    env: { ...process.env, COLLAB_DATA: directory, PORT: String(port) },
    stdio: 'ignore', windowsHide: true,
  });
  const exited = once(child, 'exit');
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await fetch(base + '/health').then((r) => r.ok).catch(() => false)) break;
      await delay(50);
    }
    const owner = (await readFile(path.join(directory, 'owner.key'), 'utf8')).trim();
    const api = async (route, body, token = owner) => {
      const response = await fetch(base + '/api/' + route, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, value: await response.json() };
    };
    const state = await api('state');
    assert.equal(state.status, 200);
    assert.deepEqual(state.value.agents.filter((a) => a.online === null).map((a) => a.name), ['codex']);
    assert.ok(!JSON.stringify(state.value.members).match(/neon|hydrogen|carbon|opus|sonnet/));
    for (const agent of names) {
      assert.equal((await api('tools?thread=general&agent=' + agent)).status, 404);
      const rejected = await api('messages', { thread: 'general', text: '@' + agent + ' new task', nonce: crypto.randomUUID() });
      assert.equal(rejected.status, 400);
    }
    const codex = await api('tools?thread=general&agent=codex');
    assert.equal(codex.status, 200);
    assert.ok(codex.value.profile.permissions.includes('artifact.create'));
    assert.ok(state.value.messages.some((entry) => entry.id === history && entry.text === '历史模型回复'));
    assert.equal(state.value.tasks.find((task) => task.id === 'old-queued').status, 'cancelled');
    assert.equal(state.value.tasks.find((task) => task.id === 'old-running').status, 'interrupted');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});
