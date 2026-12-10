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
const names = ['alpha', 'bravo', 'charlie', 'delta', 'echo'].map((name) => name + '.txt');
const keys = names.map((name) => 'inputs/' + name);
const offset = 4200;
const liveEnabled = process.env.ROOM_LIVE_ACCEPTANCE === '1';
const configuredDisabled = new Set(
  (process.env.COLLAB_DISABLED_AGENTS || '').split(',').filter(Boolean),
);

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function close(server) {
  if (!server?.listening) return;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

async function until(read, timeout, label) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await pause(75);
  }
  throw Error('Timed out waiting for ' + label);
}

function json(res, body) {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

function fixtureReply(res, message, finishReason) {
  json(res, {
    model: 'gemini-4-hydrogen',
    choices: [
      { message: { role: 'assistant', ...message }, finish_reason: finishReason },
    ],
  });
}

function provider(values, live) {
  const observed = { requests: 0, errors: [] };
  const callId = (index) => 'fixture-read-' + index;
  const server = http.createServer(async (req, res) => {
    try {
      if (req.url === '/v1/models') {
        if (!live) return json(res, { data: [{ id: 'gemini-4-hydrogen' }] });
      } else {
        assert.equal(req.url, '/v1/chat/completions');
        assert.equal(req.method, 'POST');
      }

      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      if (req.method === 'POST') {
        observed.requests++;
        const payload = JSON.parse(raw);
        if (observed.requests === 1) {
          assert.ok(
            [...values].every((value) => !raw.includes(value)),
            'initial context must omit every marker',
          );
          assert.ok(
            payload.tools.some((tool) => tool.function.name === 'workspace_read'),
            'native read tool must be registered',
          );
          if (!live) {
            assert.equal(payload.parallel_tool_calls, true);
            // Give HTTP clients time to observe the running state independently.
            await pause(100);
            return fixtureReply(
              res,
              {
                content: null,
                tool_calls: keys.map((key, index) => ({
                  id: callId(index),
                  type: 'function',
                  function: {
                    name: 'workspace_read',
                    arguments: JSON.stringify({ key, offset }),
                  },
                })),
              },
              'tool_calls',
            );
          }
        } else if (!live) {
          assert.equal(observed.requests, 2);
          const receipts = payload.messages.filter((message) => message.role === 'tool');
          assert.equal(receipts.length, keys.length);
          const result = keys.map((_, index) => {
            const receipt = receipts.find(
              (message) => message.tool_call_id === callId(index),
            );
            const data = JSON.parse(receipt.content);
            assert.equal(data.ok, true);
            assert.ok(
              data.text.trim() === values[index],
              'receipt must contain the retrieved marker',
            );
            return data.text.trim();
          });
          return fixtureReply(res, { content: result.join('\n') }, 'stop');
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
        signal: AbortSignal.timeout(155_000),
      });
      res.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('content-type') || 'application/json',
      });
      if (upstream.body) {
        const body = Readable.fromWeb(upstream.body);
        body.on('error', () => res.destroy());
        res.on('close', () => body.destroy());
        body.pipe(res);
      } else {
        res.end();
      }
    } catch (error) {
      observed.errors.push(
        error.code === 'ERR_ASSERTION'
          ? 'fixture assertion: ' + error.message.split('\n')[0]
          : 'provider request failed',
      );
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end();
    }
  });
  return { server, observed };
}

async function routerKey(live) {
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

async function runRoom(live, t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'room-native-tools-'));
  const data = path.join(directory, 'room');
  const values = names.map(() => 'FIXTURE-' + randomBytes(9).toString('hex'));
  const { server: upstream, observed } = provider(values, live);
  const reservation = http.createServer();
  let child, exited;
  try {
    const providerPort = await listen(upstream);
    const port = await listen(reservation);
    await close(reservation);
    const base = 'http://127.0.0.1:' + port;
    const env = {
      ...process.env,
      COLLAB_DATA: data,
      COLLAB_NATIVE_CODEX: '0',
      COLLAB_LEGACY_TOOLS: '0',
      PORT: String(port),
      LOCAL_ROUTER_BASE_URL: 'http://127.0.0.1:' + providerPort,
      LOCAL_ROUTER_WIRE: 'chat',
      LOCAL_ROUTER_API_KEY: await routerKey(live),
    };
    child = spawn(process.execPath, [serverPath], {
      cwd: directory,
      env,
      windowsHide: true,
      stdio: 'ignore',
    });
    exited = once(child, 'exit');
    exited.catch(() => {});
    await until(
      async () => {
        assert.equal(child.exitCode, null, 'room server must remain running');
        return fetch(base + '/health', { signal: AbortSignal.timeout(1000) }).then(
          (response) => response.ok,
          () => false,
        );
      },
      12_000,
      'isolated room',
    );

    const owner = (await readFile(path.join(data, 'owner.key'), 'utf8')).trim();
    const api = async (route, payload) => {
      const response = await fetch(base + '/api/' + route, {
        method: payload ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + owner, 'Content-Type': 'application/json' },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
        signal: AbortSignal.timeout(10_000),
      });
      assert.equal(response.status, 200, route);
      return response.json();
    };

    const thread = (await api('threads', { title: 'Isolated native tool acceptance' }))
      .id;
    const inputs = path.join(data, 'projects', thread, 'inputs');
    await mkdir(inputs, { recursive: true });
    const prefix = '0'.repeat(offset - 1) + '\n';
    await Promise.all(
      names.map((name, index) =>
        writeFile(path.join(inputs, name), prefix + values[index] + '\n'),
      ),
    );

    const dispatch = await api('messages', {
      thread,
      nonce: randomUUID(),
      text:
        '@hydrogen Use workspace_read once for each path listed here: ' +
        keys.join(', ') +
        '. These five reads are independent. Send all five calls together in one tool batch.' +
        ' For each call set offset to ' +
        offset +
        '. Once all tool results arrive, return the five retrieved values in path order, one per line.',
    });
    assert.ok(
      dispatch.job && dispatch.id,
      'dispatch returned a task and its source message',
    );
    const state = await until(
      async () => {
        const snapshot = await api('state');
        const task = snapshot.tasks.find((item) => item.id === dispatch.job);
        return (
          task &&
          ['done', 'failed', 'partial', 'interrupted', 'cancelled'].includes(
            task.status,
          ) &&
          snapshot
        );
      },
      live ? 170_000 : 20_000,
      'native tool task',
    );

    assert.deepEqual(observed.errors, []);
    const task = state.tasks.find((item) => item.id === dispatch.job);
    const replies = state.messages.filter(
      (item) => item.replyTo === dispatch.id && ['result', 'error'].includes(item.kind),
    );
    const failure = replies
      .find((item) => item.kind === 'error')
      ?.text.replace(/FIXTURE-[a-f0-9]+/g, '[marker]');
    assert.equal(task.status, 'done', failure || 'native task must finish successfully');
    assert.equal(task.thread, thread);
    assert.equal(replies.length, 1, 'exactly one final response');
    assert.equal(replies[0].kind, 'result');
    assert.ok(
      values.every((value) => replies[0].text.includes(value)),
      'final response must contain all five markers',
    );

    const entries = task.activity;
    assert.equal(
      entries.filter((entry) => entry.type === 'model.start').length,
      2,
      'one native function-call turn and one final turn',
    );
    assert.equal(observed.requests, 2, 'exactly two provider requests');
    const reads = entries.filter(
      (entry) => entry.type === 'file.read' && entry.tool === 'workspace.read',
    );
    assert.equal(reads.length, keys.length);
    assert.equal(new Set(reads.map((entry) => entry.callId)).size, keys.length);
    assert.deepEqual(reads.map((entry) => entry.path).sort(), [...keys].sort());
    const intervals = reads.map((read) => {
      const events = entries.filter((entry) => entry.callId === read.callId);
      assert.deepEqual(
        events.map((entry) => entry.type),
        ['tool.start', 'file.read', 'tool.end'],
      );
      assert.ok(
        events.every(
          (entry) => entry.path === read.path && entry.tool === 'workspace.read',
        ),
      );
      assert.ok(events.slice(1).every((entry) => entry.outcome === 'ok'));
      return { start: events[0].seq, end: events[2].seq };
    });
    if (!live) {
      assert.ok(
        Math.max(...intervals.map((item) => item.start)) <
          Math.min(...intervals.map((item) => item.end)),
        'all five reads must be in flight before any read finishes',
      );
    }
    t.diagnostic('five correlated room reads across two provider requests');
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await exited.catch(() => {});
    }
    await close(upstream);
    await close(reservation);
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test(
  'HTTP room reads five independent files in one native tool batch',
  { timeout: 40_000 },
  async (t) => runRoom(false, t),
);
if (liveEnabled && !configuredDisabled.has('hydrogen'))
  test(
    'HTTP room reads five independent files using live @hydrogen',
    { timeout: 195_000 },
    async (t) => runRoom(true, t),
  );
