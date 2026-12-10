import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const serverPath = fileURLToPath(new URL('../server.mjs', import.meta.url));
const models = { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5' };
const offset = 4200;
const liveEnabled = process.env.ROOM_LIVE_ACCEPTANCE === '1';
const configuredDisabled = new Set(
  (process.env.COLLAB_DISABLED_AGENTS || '').split(',').filter(Boolean),
);

async function bind(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function close(server) {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

async function until(read, wait, label) {
  const end = Date.now() + wait;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await pause(70);
  }
  throw Error('Timed out waiting for ' + label);
}

function reply(res, payload) {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(payload));
}

function nativeCall(id, name, args) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

function relay(live, participants) {
  const { promise: rendezvous, resolve: unblock } = Promise.withResolvers();
  const entered = new Set();
  const active = new Set();
  const attempts = new Map();
  const fileReceipts = new Map();
  const receivedReads = new Set();
  const failures = [];
  let overlap = false;
  const server = http.createServer(async (req, res) => {
    const control = new AbortController();
    res.on('close', () => control.abort());
    let participant;
    try {
      assert.ok(['/v1/models', '/v1/chat/completions'].includes(req.url));
      if (req.url === '/v1/models' && !live) {
        return reply(res, {
          data: Object.values(models).flatMap((id) =>
            ['', '-low', '-medium', '-high'].map((suffix) => ({ id: id + suffix })),
          ),
        });
      }
      const incoming = [];
      for await (const chunk of req) incoming.push(chunk);
      const raw = Buffer.concat(incoming);
      if (req.method === 'POST') {
        const body = JSON.parse(raw);
        participant = participants.find((value) => models[value.agent] === body.model);
        assert.ok(participant, 'router receives the configured base Claude model');
        const { agent, key, filename, marker } = participant;
        const count = (attempts.get(agent) || 0) + 1;
        attempts.set(agent, count);
        const receipts = new Map(
          body.messages
            .filter((message) => message.role === 'tool')
            .map((message) => [message.tool_call_id, JSON.parse(message.content)]),
        );
        for (const receipt of receipts.values()) {
          if (receipt.ok && receipt.text === marker) receivedReads.add(agent);
          if (
            receipt.ok &&
            receipt.filename === filename &&
            typeof receipt.fileId === 'string'
          ) {
            fileReceipts.set(agent, receipt.fileId);
          }
        }
        if (count === 1) {
          assert.ok(
            participants.every((value) => !raw.includes(value.marker)),
            'the initial model request contains no hidden marker',
          );
          assert.ok(body.tools.some((tool) => tool.function?.name === 'workspace_read'));
          assert.ok(body.tools.some((tool) => tool.function?.name === 'artifact_create'));
          entered.add(agent);
          active.add(agent);
          if (entered.size === participants.length) {
            overlap = active.size === participants.length;
          }
          await rendezvous;
        }
        if (!live) {
          let call;
          if (count === 1) {
            call = nativeCall(agent + '-read', 'workspace_read', { key, offset });
          } else if (count === 2) {
            const result = receipts.get(agent + '-read');
            assert.deepEqual(result, { ok: true, text: marker });
            call = nativeCall(agent + '-file', 'artifact_create', {
              filename,
              format: 'md',
              content: result.text,
            });
          } else {
            assert.equal(count, 3);
            assert.equal(receipts.get(agent + '-file')?.ok, true);
            assert.equal(typeof receipts.get(agent + '-file')?.fileId, 'string');
          }
          return reply(res, {
            model: body.model,
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: call ? null : 'File delivered successfully.',
                  ...(call ? { tool_calls: [call] } : {}),
                },
                finish_reason: call ? 'tool_calls' : 'stop',
              },
            ],
          });
        }
      }
      const upstream = await fetch('http://127.0.0.1:8045' + req.url, {
        method: req.method,
        headers: {
          Authorization: req.headers.authorization || '',
          'Content-Type': 'application/json',
        },
        ...(req.method === 'POST' ? { body: raw } : {}),
        redirect: 'error',
        signal: AbortSignal.any([control.signal, AbortSignal.timeout(130_000)]),
      });
      res.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('content-type') || 'application/json',
      });
      if (!upstream.body) return res.end();
      const stream = Readable.fromWeb(upstream.body);
      res.on('close', () => stream.destroy());
      stream.on('error', () => res.destroy());
      stream.pipe(res);
      if (!res.destroyed && !res.writableEnded) await once(res, 'close');
    } catch (error) {
      if (control.signal.aborted) return;
      failures.push(
        error.code === 'ERR_ASSERTION'
          ? error.message.split('\n')[0]
          : 'fixture router request failed',
      );
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end();
    } finally {
      if (participant) active.delete(participant.agent);
    }
  });
  return {
    server,
    failures,
    attempts,
    fileReceipts,
    receivedReads,
    unblock,
    didOverlap: () => overlap,
  };
}

async function keyFor(live) {
  if (!live) return 'fixture-only';
  if (process.env.LOCAL_ROUTER_API_KEY) return process.env.LOCAL_ROUTER_API_KEY;
  const config = await readFile(
    path.join(homedir(), '.agents', 'skills', 'local-router-model', 'config.local.json'),
    'utf8',
  );
  const key = JSON.parse(config.replace(/^\uFEFF/, '')).api_key;
  assert.ok(key, 'live router authentication is required');
  return key;
}

async function exercise(live, t) {
  const sandbox = await mkdtemp(path.join(tmpdir(), 'room-claude-agents-'));
  const data = path.join(sandbox, 'room');
  const participants = Object.keys(models).map((agent, index) => ({
    agent,
    name: index === 0 ? 'Ada' : 'Bo',
    key: 'inputs/' + agent + '.txt',
    filename: agent + '-verified.md',
    marker: 'FIXTURE-' + randomBytes(12).toString('hex'),
  }));
  const fixture = relay(live, participants);
  const reservation = http.createServer();
  let child, exited;
  try {
    const providerPort = await bind(fixture.server);
    const port = await bind(reservation);
    await close(reservation);
    const base = 'http://127.0.0.1:' + port;
    child = spawn(process.execPath, [serverPath], {
      cwd: sandbox,
      windowsHide: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        COLLAB_DATA: data,
        COLLAB_NATIVE_CODEX: '0',
        COLLAB_LEGACY_TOOLS: '0',
        PORT: String(port),
        LOCAL_ROUTER_BASE_URL: 'http://127.0.0.1:' + providerPort,
        LOCAL_ROUTER_WIRE: 'chat',
        LOCAL_ROUTER_API_KEY: await keyFor(live),
      },
    });
    exited = once(child, 'exit');
    exited.catch(() => {});
    await until(
      () => {
        assert.equal(child.exitCode, null, 'room server remains running');
        return fetch(base + '/health', { signal: AbortSignal.timeout(1000) }).then(
          (response) => response.ok,
          () => false,
        );
      },
      12_000,
      'isolated room',
    );
    const owner = (await readFile(path.join(data, 'owner.key'), 'utf8')).trim();
    const request = (token, route, payload) =>
      fetch(base + '/api/' + route, {
        method: payload ? 'POST' : 'GET',
        headers: {
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
          'Content-Type': 'application/json',
        },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
        signal: AbortSignal.timeout(10_000),
      });
    const api = async (token, route, payload) => {
      const response = await request(token, route, payload);
      assert.equal(response.status, 200, route);
      return response.json();
    };
    await Promise.all(
      participants.map(async (participant) => {
        const { name } = participant;
        participant.token = (await api(owner, 'invite', { name, role: 'member' })).token;
        const { me } = await api(participant.token, 'state');
        assert.deepEqual({ name: me.name, role: me.role }, { name, role: 'member' });
      }),
    );
    const { id: thread } = await api(participants[0].token, 'threads', {
      title: 'Shared Claude acceptance',
    });
    const project = path.join(data, 'projects', thread);
    await mkdir(path.join(project, 'inputs'), { recursive: true });
    await Promise.all(
      participants.map(({ key, marker }) =>
        writeFile(path.join(project, key), '0'.repeat(offset - 1) + '\n' + marker),
      ),
    );
    await Promise.all(
      participants.map(async (participant) => {
        const { token, agent, filename, key } = participant;
        const { job, id } = await api(token, 'messages', {
          thread,
          nonce: randomUUID(),
          text:
            '@' +
            agent +
            ' First call workspace_read with key ' +
            key +
            ' and offset ' +
            offset +
            '.' +
            ' Read no other file. After receiving the read receipt, call artifact_create with filename ' +
            filename +
            ', format md and content equal to the exact returned text. Once the file is delivered, reply with a short confirmation.',
        });
        assert.ok(job && id, 'mention queues a real task');
        Object.assign(participant, { job, source: id });
      }),
    );

    await until(
      () => {
        assert.deepEqual(fixture.failures, []);
        return fixture.didOverlap();
      },
      10_000,
      'both first model requests at the rendezvous',
    );
    const running = await api(owner, 'state');
    for (const { job, source } of participants) {
      const task = running.tasks.find((item) => item.id === job);
      assert.equal(task.status, 'running');
      assert.equal(task.thread, thread);
      assert.ok(
        !running.messages.some(
          (item) => item.replyTo === source && item.kind === 'result',
        ),
      );
    }
    fixture.unblock();

    const state = await until(
      async () => {
        assert.deepEqual(fixture.failures, []);
        const snapshot = await api(owner, 'state');
        const terminal = ['done', 'partial', 'failed', 'cancelled', 'interrupted'];
        return (
          participants.every(({ job }) =>
            terminal.includes(snapshot.tasks.find((task) => task.id === job)?.status),
          ) && snapshot
        );
      },
      live ? 155_000 : 15_000,
      'both member tasks',
    );
    assert.ok(
      fixture.didOverlap(),
      'both providers must receive their first generation requests concurrently',
    );
    assert.deepEqual(fixture.failures, []);
    for (const participant of participants) {
      const { name, agent, job, source, token, key, marker, filename } = participant;
      const other = participants.find((value) => value !== participant);
      const task = state.tasks.find((value) => value.id === job);
      const final = state.messages.find(
        (value) => value.replyTo === source && ['result', 'error'].includes(value.kind),
      );
      assert.equal(
        task.status,
        'done',
        agent +
          ' ' +
          (final?.text || task.status)
            .replace(/FIXTURE-[0-9a-f]+/g, '[marker]')
            .slice(0, 200),
      );
      assert.deepEqual(
        { name: task.owner, thread: task.thread, agent: task.agent },
        { name, thread, agent },
      );
      assert.equal(final?.kind, 'result');
      assert.equal(final.author, agent);
      assert.ok(
        fixture.attempts.get(agent) >= 3,
        'provider handled read, file delivery, and final response',
      );
      assert.ok(
        fixture.receivedReads.has(agent),
        'provider received the successful read receipt',
      );
      const reads = task.activity.filter(
        (item) => item.type === 'file.read' && item.tool === 'workspace.read',
      );
      assert.deepEqual(
        reads.map((item) => item.path),
        [key],
      );
      assert.deepEqual(
        task.activity
          .filter((item) => item.callId === reads[0].callId)
          .map((item) => item.type),
        ['tool.start', 'file.read', 'tool.end'],
      );
      const cards = state.messages.filter(
        (value) => value.replyTo === source && value.kind === 'file',
      );
      assert.equal(cards.length, 1);
      assert.equal(cards[0].author, agent);
      const file = state.files.find((value) => value.id === cards[0].fileId);
      assert.deepEqual(
        { name: file.name, thread: file.thread },
        { name: filename, thread },
      );
      assert.equal(
        fixture.fileReceipts.get(agent),
        file.id,
        'provider receipt identifies the file linked in the room',
      );
      const artifact = task.activity.find(
        (item) => item.type === 'artifact' && item.fileId === file.id,
      );
      assert.ok(artifact?.callId);
      assert.deepEqual(
        task.activity
          .filter((item) => item.callId === artifact.callId)
          .map((item) => item.type),
        ['tool.start', 'file.write', 'artifact', 'tool.end'],
      );

      assert.equal((await request(null, 'files/' + file.id)).status, 401);
      const download = await request(other.token, 'files/' + file.id);
      assert.equal(download.status, 200);
      assert.match(download.headers.get('content-disposition'), /attachment/);
      const text = await download.text();
      assert.ok(
        text.trim() === marker,
        'cross-member download contains only the correct read receipt',
      );
      assert.ok(!text.includes(other.marker));
      assert.equal((await api(token, 'state')).me.name, name);
    }
    t.diagnostic(
      'two concurrent members each read a native file and delivered an authenticated downloadable artifact',
    );
  } finally {
    fixture.unblock();
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await exited.catch(() => {});
    }
    await close(fixture.server);
    await close(reservation);
    await rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test(
  'same-room @opus and @sonnet read scoped files and deliver artifacts through native tools',
  { timeout: 40_000 },
  async (t) => exercise(false, t),
);
if (liveEnabled && !configuredDisabled.has('opus') && !configuredDisabled.has('sonnet'))
  test(
    'real @opus and @sonnet complete concurrent authenticated room deliveries',
    { timeout: 190_000 },
    async (t) => exercise(true, t),
  );
