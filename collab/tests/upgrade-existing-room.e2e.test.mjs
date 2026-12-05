import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const previousVersion = '2026.12.05.12';
const sourceFile = 'old-notes.txt';
const workspaceFile = 'outputs/old-work.txt';
const roomTitle = 'Preserved synthetic discussion';
const promptText = 'Historical task record';
const resultText = 'Historical answer for the fixture.';
const noteText = 'Historical attachment contents.';
const workText = 'Persisted workspace fixture.';
const finalText = 'Upgrade confirmed both files.';
const now = '2026-12-05T08:00:00.000Z';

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

async function until(read, label, limit = 10000) {
  const deadline = Date.now() + limit;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await pause(70);
  }
  throw Error('Timed out waiting for ' + label);
}

function provide() {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    try {
      if (req.url === '/v1/models') {
        return res.end(JSON.stringify({ data: [{ id: 'gemini-4-hydrogen' }] }));
      }
      assert.equal(req.url, '/v1/chat/completions');
      const pieces = [];
      for await (const chunk of req) pieces.push(chunk);
      const { messages, tools } = JSON.parse(Buffer.concat(pieces));
      const content = String(messages.findLast((item) => item.role === 'user').content);
      let message = { role: 'assistant', content: resultText };
      if (content.includes('UPGRADE FILE VERIFICATION')) {
        const receipts = messages.filter((item) => item.role === 'tool');
        seen.push(receipts.length);
        if (receipts.length === 0) {
          assert.ok(tools.some((tool) => tool.function.name === 'workspace_read'));
          const attachment = content.match(/inputs\/[a-f0-9]{8}-old-notes\.txt/)?.[0];
          assert.ok(attachment, 'workspace inventory includes preserved attachment');
          const tool_calls = [attachment, workspaceFile].map((key, index) => ({
            id: 'upgrade-read-' + index,
            type: 'function',
            function: { name: 'workspace_read', arguments: JSON.stringify({ key }) },
          }));
          message = { role: 'assistant', content: null, tool_calls };
        } else {
          assert.equal(receipts.length, 2);
          const body = new Map(
            receipts.map((item) => [item.tool_call_id, JSON.parse(item.content)]),
          );
          assert.deepEqual(body.get('upgrade-read-0'), { ok: true, text: noteText });
          assert.deepEqual(body.get('upgrade-read-1'), { ok: true, text: workText });
          message.content = finalText;
        }
      }
      res.end(
        JSON.stringify({
          choices: [
            { message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' },
          ],
        }),
      );
    } catch {
      res.writeHead(500).end();
    }
  });
  return { server, seen };
}

async function launch(entry, data, providerPort, cwd) {
  const reservation = http.createServer();
  const port = await listen(reservation);
  await close(reservation);
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, [entry], {
    cwd,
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
      LOCAL_ROUTER_API_KEY: 'upgrade-fixture-only',
    },
  });
  const exited = once(child, 'exit');
  exited.catch(() => {});
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited.catch(() => {});
  };
  const request = (token, url, options = {}) =>
    fetch(base + url, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(6000),
      headers: {
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...options.headers,
      },
    });
  const api = async (token, route, payload) => {
    const response = await request(
      token,
      '/api/' + route,
      payload === undefined
        ? {}
        : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          },
    );
    assert.equal(response.status, 200, route);
    return response.json();
  };
  try {
    const health = await until(async () => {
      assert.equal(child.exitCode, null, 'room server must remain running');
      const response = await request(null, '/health').catch(() => null);
      return response?.ok && response.json();
    }, 'room health');
    return { health, request, api, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

const hash = (token) => createHash('sha256').update(token).digest('hex');
const newToken = () => randomBytes(32).toString('base64url');

async function seedFromVersionedSchema(data) {
  await mkdir(data, { recursive: true });
  const owner = newToken(),
    member = newToken(),
    bridge = newToken();
  const thread = randomUUID(),
    job = randomUUID(),
    file = randomUUID();
  const source = 1,
    result = 2,
    card = 3;
  const local = 'inputs/' + file.slice(0, 8) + '-' + sourceFile;

  // Schema subset recorded from 2026.12.05.12 (store, room history, and attachments).
  // New release opens a populated database without depending on Git history.
  const db = new DatabaseSync(path.join(data, 'room.sqlite'));
  try {
    db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE persons(name TEXT PRIMARY KEY COLLATE NOCASE, role TEXT NOT NULL, hash TEXT UNIQUE, seen INTEGER DEFAULT 0);
      CREATE TABLE threads(id TEXT PRIMARY KEY,title TEXT NOT NULL);
      CREATE TABLE messages(id INTEGER PRIMARY KEY,thread TEXT,author TEXT,text TEXT,time TEXT,kind TEXT,nonce TEXT,UNIQUE(author,nonce));
      CREATE TABLE tasks(id TEXT PRIMARY KEY,thread TEXT,agent TEXT,owner TEXT,status TEXT,instruction TEXT,handoff TEXT,parent TEXT,heartbeat INTEGER,source INTEGER);
      CREATE TABLE files(id TEXT PRIMARY KEY,thread TEXT,name TEXT,size INTEGER,local TEXT);
      CREATE TABLE task_settings(task TEXT PRIMARY KEY,options TEXT NOT NULL,usage TEXT);
      CREATE TABLE room_activity(seq INTEGER PRIMARY KEY AUTOINCREMENT,task TEXT NOT NULL,label TEXT NOT NULL,kind TEXT NOT NULL,time TEXT NOT NULL,event TEXT NOT NULL DEFAULT '{}');
      CREATE TABLE room_thread_meta(thread TEXT PRIMARY KEY,createdBy TEXT,parentThread TEXT,forkMessage INTEGER);
      CREATE TABLE room_thread_user(member TEXT COLLATE NOCASE,thread TEXT,pinned INTEGER DEFAULT 0,archived INTEGER DEFAULT 0,lastRead INTEGER DEFAULT 0,PRIMARY KEY(member,thread));
      CREATE TABLE room_message_meta(id INTEGER PRIMARY KEY,origin INTEGER,replyTo INTEGER,withdrawn INTEGER DEFAULT 0);
      CREATE TABLE room_initial_state(key TEXT PRIMARY KEY,value INTEGER NOT NULL);
      CREATE TABLE chat_attachments(message INTEGER PRIMARY KEY,file TEXT NOT NULL UNIQUE);
      INSERT INTO room_initial_state VALUES('read-baseline',0);
    `);
    const person = db.prepare('INSERT INTO persons(name,role,hash) VALUES(?,?,?)');
    person.run('主持人', 'owner', hash(owner));
    person.run('Ada', 'member', hash(member));
    person.run('OpenWebUI', 'bridge', hash(bridge));
    db.prepare('INSERT INTO threads VALUES(?,?)').run(thread, roomTitle);
    db.prepare('INSERT INTO room_thread_meta(thread,createdBy) VALUES(?,?)').run(
      thread,
      'Ada',
    );
    db.prepare(
      'INSERT INTO room_thread_user(member,thread,pinned,lastRead) VALUES(?,?,?,?)',
    ).run('Ada', thread, 1, card);
    const msg = db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?)');
    msg.run(source, thread, 'Ada', '@hydrogen ' + promptText, now, 'chat', randomUUID());
    msg.run(result, thread, 'hydrogen', resultText, now, 'result', 'job:' + job);
    msg.run(card, thread, 'Ada', sourceFile, now, 'file', null);
    const meta = db.prepare('INSERT INTO room_message_meta(id,replyTo) VALUES(?,?)');
    meta.run(result, source);
    meta.run(card, source);
    db.prepare('INSERT INTO tasks VALUES(?,?,?,?,?,?,?,?,?,?)').run(
      job,
      thread,
      'hydrogen',
      'Ada',
      'done',
      promptText,
      null,
      null,
      0,
      source,
    );
    db.prepare('INSERT INTO task_settings VALUES(?,?,?)').run(
      job,
      JSON.stringify({ mode: 'execute' }),
      null,
    );
    db.prepare(
      'INSERT INTO room_activity(task,label,kind,time,event) VALUES(?,?,?,?,?)',
    ).run(
      job,
      'Historical task finished',
      'action',
      now,
      JSON.stringify({ type: 'session.end', outcome: 'ok' }),
    );
    db.prepare('INSERT INTO files VALUES(?,?,?,?,?)').run(
      file,
      thread,
      sourceFile,
      Buffer.byteLength(noteText),
      local,
    );
    db.prepare('INSERT INTO chat_attachments VALUES(?,?)').run(card, file);
  } finally {
    db.close();
  }
  await Promise.all([
    writeFile(path.join(data, 'owner.key'), owner, { mode: 0o600 }),
    writeFile(path.join(data, 'webui.key'), bridge, { mode: 0o600 }),
  ]);
  const fixture = {
    owner,
    member,
    bridge,
    thread,
    job,
    file,
    source,
    result,
    card,
    local,
  };
  await materializeFiles(data, fixture, true);
  return fixture;
}

async function materializeFiles(data, fixture, seedAttachment) {
  const project = path.join(data, 'projects', fixture.thread);
  await mkdir(path.join(project, 'outputs'), { recursive: true });
  await writeFile(path.join(project, workspaceFile), workText);
  if (seedAttachment) {
    await mkdir(path.join(data, 'attachments'), { recursive: true });
    await mkdir(path.join(project, 'inputs'), { recursive: true });
    await writeFile(path.join(data, 'attachments', fixture.file), noteText);
    await writeFile(path.join(project, fixture.local), noteText);
  }
}

async function seedThroughPreviousServer(entry, data, providerPort, cwd) {
  const room = await launch(entry, data, providerPort, cwd);
  try {
    assert.equal(room.health.version, previousVersion);
    const owner = (await readFile(path.join(data, 'owner.key'), 'utf8')).trim();
    const bridge = (await readFile(path.join(data, 'webui.key'), 'utf8')).trim();
    const member = (await room.api(owner, 'invite', { name: 'Ada', role: 'member' }))
      .token;
    const thread = (await room.api(member, 'threads', { title: roomTitle })).id;
    await room.api(member, 'thread-action', { thread, action: 'pin', value: true });
    const { id: source, job } = await room.api(member, 'messages', {
      thread,
      text: '@hydrogen ' + promptText,
      nonce: randomUUID(),
    });
    const oldState = await until(async () => {
      const state = await room.api(member, 'state');
      return (
        state.messages.some(
          (message) => message.kind === 'result' && message.replyTo === source,
        ) && state
      );
    }, 'previous release task result');
    const result = oldState.messages.find(
      (message) => message.kind === 'result' && message.replyTo === source,
    ).id;
    const uploaded = await room.request(
      member,
      '/api/files?thread=' + thread + '&name=' + sourceFile + '&replyTo=' + source,
      {
        method: 'POST',
        body: noteText,
      },
    );
    assert.equal(uploaded.status, 200);
    const { id: file, messageId: card } = await uploaded.json();
    await room.api(member, 'thread-action', { thread, action: 'read', at: card });
    const fixture = {
      owner,
      member,
      bridge,
      thread,
      job,
      source,
      result,
      file,
      card,
      local: 'inputs/' + file.slice(0, 8) + '-' + sourceFile,
    };
    await materializeFiles(data, fixture, false);
    return fixture;
  } finally {
    await room.stop();
  }
}

async function copyRoom(source, target) {
  await cp(source, target, {
    recursive: true,
    errorOnExist: true,
    filter: (item) => !/^room\.sqlite(?:-wal|-shm)?$/.test(path.basename(item)),
  });
  const db = new DatabaseSync(path.join(source, 'room.sqlite'));
  try {
    db.prepare('VACUUM INTO ?').run(path.join(target, 'room.sqlite'));
  } finally {
    db.close();
  }
}

async function verifyUpgrade(previousEntry, t) {
  const sandbox = await mkdtemp(path.join(tmpdir(), 'room-upgrade-fixture-'));
  const prior = path.join(sandbox, 'previous');
  const target = path.join(sandbox, 'upgraded');
  const provider = provide();
  let room;
  try {
    const providerPort = await listen(provider.server);
    const fixture = previousEntry
      ? await seedThroughPreviousServer(previousEntry, prior, providerPort, sandbox)
      : await seedFromVersionedSchema(prior);
    await copyRoom(prior, target);
    const originalDb = createHash('sha256')
      .update(await readFile(path.join(prior, 'room.sqlite')))
      .digest('hex');
    room = await launch(path.join(root, 'server.mjs'), target, providerPort, sandbox);
    const release = JSON.parse(await readFile(path.join(root, 'release.json'), 'utf8'));
    assert.equal(room.health.version, release.version);

    const html = await room.request(null, '/');
    assert.equal(html.status, 200);
    const document = await readFile(path.join(root, 'src', 'web', 'index.html'), 'utf8');
    assert.equal(
      await html.text(),
      document.replaceAll('__ROOM_RELEASE__', release.version),
      'root launcher serves the migrated source assets and the launched release version',
    );
    for (const asset of [
      '/app.js',
      '/style.css',
      '/room-format.js',
      '/room-release.js',
    ]) {
      const response = await room.request(null, asset);
      assert.equal(response.status, 200, asset);
      assert.ok((await response.text()).length > 20, asset + ' serves real content');
    }
    assert.equal((await room.request(null, '/api/state')).status, 401);
    assert.equal((await room.request(newToken(), '/api/state')).status, 401);
    assert.equal((await room.api(fixture.owner, 'state')).me.role, 'owner');
    const state = await room.api(fixture.member, 'state');
    assert.equal(state.me.name, 'Ada');
    assert.equal(state.me.role, 'member');
    assert.equal(
      (
        await room.request(fixture.member, '/api/invite', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'unauthorized-fixture', role: 'member' }),
        })
      ).status,
      403,
    );
    assert.ok(
      (await readFile(path.join(target, 'owner.key'), 'utf8')).trim() === fixture.owner,
      'owner key persisted',
    );
    assert.ok(
      (await readFile(path.join(target, 'webui.key'), 'utf8')).trim() === fixture.bridge,
      'bridge key persisted',
    );
    const bridge = await room.request(fixture.bridge, '/v1/models');
    assert.equal(bridge.status, 200);
    assert.ok((await bridge.json()).data.some((model) => model.id === 'project-codex'));
    assert.equal((await room.request(fixture.bridge, '/api/state')).status, 403);

    const thread = state.threads.find((item) => item.id === fixture.thread);
    assert.equal(thread.title, roomTitle);
    assert.equal(thread.createdBy, 'Ada');
    assert.equal(thread.pinned, true);
    assert.equal(thread.unread, 0);
    const source = state.messages.find((item) => item.id === fixture.source);
    assert.equal(source.text, '@hydrogen ' + promptText);
    const oldReply = state.messages.find((item) => item.id === fixture.result);
    assert.equal(oldReply.kind, 'result');
    assert.equal(oldReply.replyTo, fixture.source);
    assert.equal(oldReply.taskId, fixture.job);
    assert.equal(oldReply.text, resultText);
    const card = state.messages.find((item) => item.id === fixture.card);
    assert.equal(card.replyTo, fixture.source);
    assert.equal(card.fileId, fixture.file);
    const oldTask = state.tasks.find((item) => item.id === fixture.job);
    assert.equal(oldTask.status, 'done');
    assert.ok(
      oldTask.activity.some(
        (item) => item.type === 'session.end' && item.outcome === 'ok',
      ),
    );
    const download = await room.request(fixture.member, '/api/files/' + fixture.file);
    assert.equal(download.status, 200);
    assert.match(download.headers.get('content-disposition'), /old-notes\.txt/);
    assert.equal(await download.text(), noteText);

    const verification = await room.api(fixture.member, 'messages', {
      thread: fixture.thread,
      nonce: randomUUID(),
      replyTo: fixture.source,
      text: '@hydrogen UPGRADE FILE VERIFICATION. Read the two preserved files.',
    });
    const finalState = await until(async () => {
      const snapshot = await room.api(fixture.member, 'state');
      const task = snapshot.tasks.find((item) => item.id === verification.job);
      return task && ['done', 'failed', 'partial'].includes(task.status) && snapshot;
    }, 'new post-upgrade workspace task');
    const newTask = finalState.tasks.find((item) => item.id === verification.job);
    assert.equal(newTask.status, 'done');
    const reads = newTask.activity.filter(
      (item) => item.type === 'file.read' && item.tool === 'workspace.read',
    );
    assert.deepEqual(
      reads.map((item) => item.path).sort(),
      [fixture.local, workspaceFile].sort(),
    );
    assert.deepEqual(provider.seen, [0, 2]);
    assert.equal(
      finalState.messages.find(
        (item) => item.kind === 'result' && item.replyTo === verification.id,
      )?.text,
      finalText,
    );
    assert.equal(
      createHash('sha256')
        .update(await readFile(path.join(prior, 'room.sqlite')))
        .digest('hex'),
      originalDb,
      'running the upgrade never writes to the prior copy',
    );
    t.diagnostic(
      previousEntry
        ? 'real .12 service created the synthetic data'
        : 'versioned .12 fixture required no prior Git checkout',
    );
  } finally {
    try {
      await room?.stop();
    } finally {
      await close(provider.server);
      await rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

test(
  'current root launcher opens a copied 2026.12.05.12 room with authentication and history',
  { timeout: 35_000 },
  async (t) => verifyUpgrade(null, t),
);
test(
  'upgrade preserves a room created by the actual previous release HTTP service',
  {
    timeout: 50_000,
    skip: !process.env.ROOM_PREVIOUS_RELEASE_SERVER,
  },
  async (t) => verifyUpgrade(path.resolve(process.env.ROOM_PREVIOUS_RELEASE_SERVER), t),
);
