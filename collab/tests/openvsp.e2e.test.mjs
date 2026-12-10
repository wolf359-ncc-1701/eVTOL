import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const executable = process.env.COLLAB_OPENVSP_EXE;
const live = process.env.ROOM_LIVE_ACCEPTANCE === '1';
const configuredDisabled = new Set(
  (process.env.COLLAB_DISABLED_AGENTS || '').split(',').filter(Boolean),
);
const plugin = 'room.openvsp';
const input = {
  filename: 'room-model.vsp3',
  components: [
    { name: 'Test Pod', type: 'POD', length: 4, x: 2 },
    { name: 'Test Wing', type: 'WING', scale: 1.2 },
  ],
};

async function listening(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function until(check, timeout = 12000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(100);
  }
  assert.fail('OpenVSP acceptance did not reach the expected state');
}

test('OpenVSP rejects script text, unknown fields and path escapes', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'openvsp-validation-'));
  const original = process.env.COLLAB_DATA;
  process.env.COLLAB_DATA = directory;
  const { normalizeOpenVspRequest } = await import('../src/server/openvsp.mjs');
  const { db } = await import('../src/server/store.mjs');
  try {
    assert.deepEqual(normalizeOpenVspRequest(input), input);
    for (const filename of [
      '../model.vsp3',
      'NUL.vsp3',
      'evil.vspscript',
      'model .vsp3',
    ]) {
      assert.throws(() => normalizeOpenVspRequest({ ...input, filename }));
    }
    for (const change of [
      { name: '"; Print("oops' },
      { type: 'CUSTOM' },
      { scale: Infinity },
      { script: 'void main(){}' },
    ]) {
      assert.throws(() =>
        normalizeOpenVspRequest({
          ...input,
          components: [{ ...input.components[0], ...change }],
        }),
      );
    }
  } finally {
    db.close();
    if (original === undefined) delete process.env.COLLAB_DATA;
    else process.env.COLLAB_DATA = original;
    await rm(directory, { recursive: true, force: true });
  }
});

async function verifyRoom(liveAgent, t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'openvsp-room-'));
  const failures = [];
  const agent = liveAgent || 'sonnet';
  const model = 'claude-sonnet-5-5';
  const fixture = http.createServer(async (req, res) => {
    try {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: model }] }));
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      const tool = body.tools.find((entry) => entry.function.name === 'openvsp_create');
      const receipt = body.messages.findLast((entry) => entry.role === 'tool');
      const noPlugin = body.messages.at(-1).content?.includes('plain reply');
      if (noPlugin) assert.equal(tool, undefined);
      if (!receipt && !noPlugin) assert.ok(tool);
      if (receipt) assert.ok(JSON.parse(receipt.content).fileId);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta =
        receipt || noPlugin
          ? { content: 'Done.' }
          : {
              tool_calls: [
                {
                  index: 0,
                  id: 'call-vsp',
                  type: 'function',
                  function: { name: 'openvsp_create', arguments: JSON.stringify(input) },
                },
              ],
            };
      const frame = (delta, finish_reason = null) =>
        'data: ' +
        JSON.stringify({ model, choices: [{ index: 0, delta, finish_reason }] }) +
        '\n\n';
      res.end(
        frame(delta) +
          frame({}, receipt || noPlugin ? 'stop' : 'tool_calls') +
          'data: [DONE]\n\n',
      );
    } catch (error) {
      failures.push(error.message);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  const hold = http.createServer();
  const port = await listening(hold);
  await new Promise((resolve) => hold.close(resolve));
  const env = {
    ...process.env,
    COLLAB_DATA: directory,
    PORT: String(port),
    COLLAB_NATIVE_CODEX: '0',
    LOCAL_ROUTER_WIRE: 'chat',
    COLLAB_LEGACY_TOOLS: '0',
  };
  if (!liveAgent) {
    env.LOCAL_ROUTER_BASE_URL = 'http://127.0.0.1:' + (await listening(fixture));
    env.LOCAL_ROUTER_API_KEY = 'fixture';
  }
  const room = spawn(
    process.execPath,
    [fileURLToPath(new URL('../server.mjs', import.meta.url))],
    { env, windowsHide: true, stdio: 'ignore' },
  );
  const exited = once(room, 'exit');
  try {
    const base = 'http://127.0.0.1:' + port;
    await until(() =>
      fetch(base + '/health').then(
        (r) => r.ok,
        () => false,
      ),
    );
    const owner = (await readFile(path.join(directory, 'owner.key'), 'utf8')).trim();
    const request = (token, route, body) =>
      fetch(base + '/api/' + route, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: body
          ? JSON.stringify(route === 'messages' ? { ...body, nonce: randomUUID() } : body)
          : undefined,
        signal: AbortSignal.timeout(10000),
      });
    const api = async (token, route, body) => {
      const response = await request(token, route, body);
      if (response.status !== 200)
        assert.fail(route + ' ' + response.status + ' ' + (await response.text()));
      return response.json();
    };
    const { token } = await api(owner, 'invite', { name: 'Ada', role: 'member' });
    const caps = await api(token, 'tools?thread=general&agent=' + agent);
    assert.ok(caps.plugins.some((entry) => entry.id === plugin));
    assert.equal(
      (
        await request(token, 'messages', {
          thread: 'general',
          text: '@' + agent + ' plan only',
          options: { mode: 'plan', plugins: [plugin] },
        })
      ).status,
      400,
    );
    const { job } = await api(token, 'messages', {
      thread: 'general',
      text:
        '@' +
        agent +
        ' Use openvsp_create once with this exact argument object, then confirm the returned receipt: ' +
        JSON.stringify(input),
      options: { plugins: [plugin] },
    });
    if (agent === 'codex') await api(owner, 'approve', { id: job });
    const state = await until(async () => {
      assert.deepEqual(failures, []);
      const snapshot = await api(token, 'state');
      const task = snapshot.tasks.find((entry) => entry.id === job);
      if (!['done', 'running', 'queued'].includes(task?.status))
        assert.fail(
          'Unexpected OpenVSP task state: ' +
            task?.status +
            ' ' +
            (task?.activity?.at(-2)?.label || ''),
        );
      if (task?.status === 'done') return snapshot;
    }, 80000);
    const activity = state.tasks.find((entry) => entry.id === job).activity;
    const delivery = activity.find(
      (entry) => entry.type === 'artifact' && entry.tool === 'openvsp.create',
    );
    assert.ok(delivery);
    assert.deepEqual(
      activity
        .filter((entry) => entry.callId === delivery.callId)
        .map((entry) => entry.type),
      ['tool.start', 'file.write', 'artifact', 'tool.end'],
    );
    const response = await request(owner, 'files/' + delivery.fileId);
    assert.equal(response.status, 200);
    const modelXml = await response.text();
    assert.match(modelXml, /<Vsp_Geometry>/);
    assert.match(modelXml, /<Name>Test Pod<\/Name>/);
    assert.match(modelXml, /<Name>Test Wing<\/Name>/);
    assert.match(modelXml, /<Length Value="4\.0+e\+00"/);
    assert.match(modelXml, /<X_Rel_Location Value="2\.0+e\+00"/);
    if (!liveAgent) {
      const plain = await api(token, 'messages', {
        thread: 'general',
        text: '@sonnet plain reply',
      });
      await until(async () => {
        assert.deepEqual(failures, []);
        const snapshot = await api(token, 'state');
        return snapshot.tasks.find((entry) => entry.id === plain.job)?.status === 'done';
      });
    }
    t.diagnostic(
      'OpenVSP saved and reopened the model; another authenticated member downloaded it.',
    );
  } finally {
    if (room.exitCode === null && room.signalCode === null) room.kill();
    await exited;
    if (fixture.listening) await new Promise((resolve) => fixture.close(resolve));
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
}

test(
  'a selected OpenVSP plugin delivers genuine geometry through native tool calling',
  { skip: !executable, timeout: 95000 },
  (t) => verifyRoom(null, t),
);
if (live && !configuredDisabled.has('hydrogen') && executable)
  test(
    'live Hydrogen invokes the OpenVSP plugin and delivers a real .vsp3 file',
    { timeout: 95000 },
    (t) => verifyRoom('hydrogen', t),
  );

test(
  'live Codex invokes OpenVSP through a dynamic tool after owner approval',
  { skip: !live || !executable, timeout: 95000 },
  (t) => verifyRoom('codex', t),
);
