import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const serverPath = fileURLToPath(new URL('../server.mjs', import.meta.url));
const liveEnabled = process.env.ROOM_LIVE_ACCEPTANCE === '1';
const configuredDisabled = new Set(
  (process.env.COLLAB_DISABLED_AGENTS || '').split(',').filter(Boolean),
);
const models = ['hydrogen', 'neon'];

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
async function close(server) {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
async function until(read, limit, label) {
  const end = Date.now() + limit;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await pause(50);
  }
  throw Error('Timed out waiting for ' + label);
}

function fixtureProvider(live, markers) {
  const { promise: bothArrived, resolve: openBarrier } = Promise.withResolvers();
  const { promise: finish, resolve: release } = Promise.withResolvers();
  const active = new Set();
  const requested = [];
  const errors = [];
  let overlap = false;
  let lateChunksAttempted = 0;
  const server = http.createServer(async (req, res) => {
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    let model;
    try {
      if (req.url === '/v1/models' && !live) {
        res.setHeader('Content-Type', 'application/json');
        return res.end(
          JSON.stringify({ data: models.map((agent) => ({ id: 'gemini-4-' + agent })) }),
        );
      }
      assert.ok(['/v1/models', '/v1/chat/completions'].includes(req.url));
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      if (req.method === 'POST') {
        const payload = JSON.parse(raw);
        model = models.find((agent) => payload.model === 'gemini-4-' + agent);
        assert.ok(model, 'expected Hydrogen or Neon');
        requested.push(model);
        assert.ok(payload.stream, 'use streaming provider wire');
        const instruction = payload.messages
          .filter((message) => message.role === 'user')
          .at(-1);
        assert.ok(
          JSON.stringify(instruction).includes(markers[model]),
          'provider prompt belongs to the current task',
        );
        active.add(model);
        if (active.size === models.length) {
          overlap = true;
          openBarrier();
        }
        await bothArrived;
      }
      if (live) {
        const upstream = await fetch('http://127.0.0.1:8045' + req.url, {
          method: req.method,
          headers: {
            Authorization: req.headers.authorization || '',
            'Content-Type': 'application/json',
          },
          ...(req.method === 'POST' ? { body: raw } : {}),
          redirect: 'error',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(150_000)]),
        });
        res.writeHead(upstream.status, {
          'Content-Type': upstream.headers.get('content-type') || 'application/json',
        });
        if (!upstream.body) return res.end();
        const body = Readable.fromWeb(upstream.body);
        body.on('error', () => res.destroy());
        res.on('close', () => body.destroy());
        body.pipe(res);
        if (model && !res.destroyed && !res.writableEnded) await once(res, 'close');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const chunk = (text, reason = null) =>
        res.write(
          'data: ' +
            JSON.stringify({
              model: 'gemini-4-' + model,
              choices: [
                { index: 0, delta: text ? { content: text } : {}, finish_reason: reason },
              ],
            }) +
            '\n\n',
        );
      chunk(markers[model] + ' first public sentence. ');
      await finish;
      lateChunksAttempted++;
      if (res.destroyed) return;
      chunk('END-' + markers[model]);
      chunk('', 'stop');
      res.end('data: [DONE]\n\n');
    } catch (error) {
      if (controller.signal.aborted) return;
      errors.push(
        error.code === 'ERR_ASSERTION'
          ? error.message.split('\n')[0]
          : 'provider relay failed',
      );
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end();
    } finally {
      if (model) active.delete(model);
    }
  });
  return {
    server,
    errors,
    requested,
    release,
    unblock: openBarrier,
    overlapping: () => overlap,
    lateChunksAttempted: () => lateChunksAttempted,
  };
}

async function subscribe(base, token, thread) {
  const control = new AbortController();
  const timer = setTimeout(() => control.abort(), 7000);
  let response;
  try {
    response = await fetch(base + '/api/activity?thread=' + encodeURIComponent(thread), {
      headers: { Authorization: 'Bearer ' + token },
      signal: control.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const packets = [];
  const reader = (async () => {
    const decoder = new TextDecoder();
    let pending = '';
    try {
      for await (const chunk of response.body) {
        pending += decoder.decode(chunk, { stream: true });
        let boundary;
        while ((boundary = pending.indexOf('\n\n')) >= 0) {
          const frame = pending.slice(0, boundary);
          pending = pending.slice(boundary + 2);
          const event = frame.match(/^event: (.+)$/m)?.[1];
          const data = frame.match(/^data: (.+)$/m)?.[1];
          if (event && data) packets.push({ event, packet: JSON.parse(data) });
        }
      }
    } catch (error) {
      if (!control.signal.aborted) throw error;
    }
  })();
  reader.catch(() => {});
  return {
    packets,
    async stop() {
      control.abort();
      await reader;
    },
  };
}

async function routerKey(live) {
  if (!live) return 'fixture-only';
  if (process.env.LOCAL_ROUTER_API_KEY) return process.env.LOCAL_ROUTER_API_KEY;
  const raw = await readFile(
    path.join(homedir(), '.agents', 'skills', 'local-router-model', 'config.local.json'),
    'utf8',
  );
  const key = JSON.parse(raw.replace(/^\uFEFF/, '')).api_key;
  assert.ok(key, 'live router authentication is required');
  return key;
}

async function concurrentRoom(live, t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'room-concurrent-streams-'));
  const data = path.join(directory, 'room');
  const markers = Object.fromEntries(
    models.map((agent) => [agent, 'STREAM-' + randomUUID().slice(0, 8)]),
  );
  const fixture = fixtureProvider(live, markers);
  const reservation = http.createServer();
  const streams = [];
  let child, exited;
  try {
    const providerPort = await listen(fixture.server);
    const port = await listen(reservation);
    await close(reservation);
    const base = 'http://127.0.0.1:' + port;
    child = spawn(process.execPath, [serverPath], {
      cwd: directory,
      windowsHide: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        COLLAB_DATA: data,
        COLLAB_NATIVE_CODEX: '0',
        COLLAB_LEGACY_TOOLS: '0',
        COLLAB_STREAM_RECOVERY: '0',
        PORT: String(port),
        LOCAL_ROUTER_BASE_URL: 'http://127.0.0.1:' + providerPort,
        LOCAL_ROUTER_WIRE: 'chat',
        LOCAL_ROUTER_API_KEY: await routerKey(live),
      },
    });
    exited = once(child, 'exit');
    exited.catch(() => {});
    await until(
      () => {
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
    async function api(token, route, payload) {
      const response = await fetch(base + '/api/' + route, {
        method: payload ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
        signal: AbortSignal.timeout(10_000),
      });
      assert.equal(response.status, 200, route);
      return response.json();
    }
    const [{ id: thread }, { id: otherThread }] = await Promise.all([
      api(owner, 'threads', { title: 'Shared public stream' }),
      api(owner, 'threads', { title: 'Unrelated discussion' }),
    ]);
    const unrelated = await subscribe(base, owner, otherThread);
    streams.push(unrelated);
    const participants = await Promise.all(
      models.map(async (agent, index) => {
        const name = index === 0 ? 'Ada' : 'Bo';
        const token = (await api(owner, 'invite', { name, role: 'member' })).token;
        const watch = await subscribe(base, token, thread);
        streams.push(watch);
        return { agent, name, token, thread, watch, marker: markers[agent] };
      }),
    );
    await Promise.all(
      participants.map(async (participant) => {
        const { token, agent, thread, marker } = participant;
        const { job, id } = await api(token, 'messages', {
          thread,
          nonce: randomUUID(),
          text:
            '@' +
            agent +
            ' Begin your first public sentence exactly with ' +
            marker +
            '. Then write 8 short numbered facts about the stages of the water cycle. No tools, no files. Reply in plain text.',
        });
        assert.ok(job && id);
        Object.assign(participant, { job, source: id });
      }),
    );

    for (const participant of participants) {
      const { agent, thread, job, source, marker, watch } = participant;
      const first = await until(
        () => {
          assert.deepEqual(fixture.errors, []);
          return watch.packets.find(
            (frame) =>
              frame.event === 'room-text' &&
              frame.packet.task === job &&
              frame.packet.live?.text.includes(marker),
          );
        },
        live ? 100_000 : 7000,
        agent + ' room-text event',
      );
      assert.deepEqual(
        {
          thread: first.packet.thread,
          task: first.packet.task,
          source: first.packet.source,
          agent: first.packet.agent,
        },
        { thread, task: job, source, agent },
      );
      assert.equal(typeof first.packet.live.summary, 'string');
      assert.ok(
        Number.isSafeInteger(first.packet.live.revision) &&
          first.packet.live.revision >= 1,
      );
      assert.ok(
        Number.isSafeInteger(first.packet.live.seq) && first.packet.live.seq >= 1,
      );
      assert.ok(!first.packet.live.text.includes('END-' + marker));
    }
    assert.ok(fixture.overlapping(), 'both provider requests must overlap at the relay');
    assert.deepEqual([...fixture.requested].sort(), [...models].sort());
    const before = await api(owner, 'state');
    if (!live) {
      for (const { job, source } of participants) {
        assert.equal(before.tasks.find((task) => task.id === job).status, 'running');
        assert.ok(
          !before.messages.some(
            (message) => message.kind === 'result' && message.replyTo === source,
          ),
        );
      }
      await api(owner, 'cancel', { id: participants[1].job });
      fixture.release();
      await until(
        () => fixture.lateChunksAttempted() === 2,
        3000,
        'attempted late provider chunks',
      );
    }

    for (const participant of participants) {
      const { name, token, thread, job, source, agent, marker, watch } = participant;
      const cancelled = !live && agent === 'neon';
      const terminal = await until(
        () =>
          watch.packets.find(
            (frame) =>
              frame.event === 'activity' &&
              frame.packet.task === job &&
              frame.packet.entry.type === 'session.end',
          ),
        live ? 100_000 : 7000,
        agent + ' terminal SSE',
      );
      const state = await api(token, 'state');
      const task = state.tasks.find((task) => task.id === job);
      assert.equal(task.owner, name);
      assert.equal(task.status, cancelled ? 'cancelled' : 'done');
      assert.ok(!task.live, 'terminal state must clear the in-progress reply');
      const frames = watch.packets.filter(
        (frame) => frame.event === 'room-text' && frame.packet.task === job,
      );
      assert.ok(
        frames.every(
          (frame) =>
            frame.packet.thread === thread &&
            frame.packet.task === job &&
            frame.packet.agent === agent &&
            frame.packet.source === source,
        ),
      );
      assert.ok(
        frames.every((frame) =>
          models
            .filter((other) => other !== agent)
            .every(
              (other) => !JSON.stringify(frame.packet.live).includes(markers[other]),
            ),
        ),
      );
      assert.ok(
        frames.every(
          (frame, index) =>
            !index || frame.packet.live.seq > frames[index - 1].packet.live.seq,
        ),
      );
      assert.ok(
        watch.packets.indexOf(
          frames.find((frame) => frame.packet.live.text.includes(marker)),
        ) < watch.packets.indexOf(terminal),
        'the public body arrives before terminal activity',
      );
      assert.ok(
        watch.packets
          .slice(watch.packets.indexOf(terminal) + 1)
          .every((frame) => frame.event !== 'room-text' || frame.packet.task !== job),
        'terminal event must silence late room-text',
      );
      const finals = state.messages.filter(
        (message) => message.kind === 'result' && message.replyTo === source,
      );
      assert.equal(finals.length, cancelled ? 0 : 1);
      if (cancelled)
        assert.ok(
          frames.every((frame) => !frame.packet.live.text.includes('END-' + marker)),
        );
      else {
        assert.ok(
          finals[0].text.includes(marker),
          'final answer includes the current discussion marker',
        );
        assert.ok(
          models
            .filter((other) => other !== agent)
            .every((other) => !finals[0].text.includes(markers[other])),
          'final answer excludes other discussion markers',
        );
      }
    }
    for (const viewer of participants) {
      for (const { job, marker } of participants) {
        await until(
          () =>
            viewer.watch.packets.some(
              (frame) =>
                frame.event === 'room-text' &&
                frame.packet.task === job &&
                frame.packet.live.text.includes(marker),
            ),
          3000,
          'both shared discussion replies for ' + viewer.name,
        );
      }
      assert.ok(
        viewer.watch.packets.every((frame) => frame.packet.thread === thread),
        'shared subscribers receive events only for the selected discussion',
      );
    }
    assert.deepEqual(
      unrelated.packets,
      [],
      'the unrelated discussion receives no task activity or text',
    );
    t.diagnostic(
      'both members saw distinct, concurrent public replies in the same discussion',
    );
  } finally {
    fixture.unblock();
    fixture.release();
    try {
      await Promise.all(streams.map((stream) => stream.stop()));
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill();
        await exited.catch(() => {});
      }
      await close(fixture.server);
      await close(reservation);
      await rm(directory, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
  }
}

test(
  'concurrent member replies stream distinct public text and cancellation stops late text',
  { timeout: 35_000 },
  async (t) => concurrentRoom(false, t),
);
if (
  liveEnabled &&
  models.every((model) => !configuredDisabled.has(model))
)
  test(
    'live Hydrogen and Neon overlap and stream isolated public room text',
    { timeout: 200_000 },
    async (t) => concurrentRoom(true, t),
  );
