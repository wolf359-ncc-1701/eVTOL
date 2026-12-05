import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, readdir } from 'node:fs/promises';

// Set the data root before loading either app module: store creates its DB on import.
const saved = process.env.COLLAB_DATA;
const tmp = await mkdtemp(path.join(os.tmpdir(), 'room-thread-test-'));
process.env.COLLAB_DATA = tmp;
const { db, data, run, one, rows, account, message } = await import(
  '../src/server/store.mjs'
);
assert.equal(data, tmp);
const owner = { ...one("SELECT name,role FROM persons WHERE role='owner'") },
  alice = { name: 'Alice', role: 'member' },
  bob = { name: 'Bob', role: 'member' };
account('Alice', 'member');
account('Bob', 'member');
account('station', 'worker');
const legacy = message('general', 'Bob', 'pre-migration @Alice');
const {
  roomThreads,
  roomMessages,
  roomMembers,
  applyThreadAction: act,
  withdraw,
  associate,
  linkReply,
  validateReply,
  replyContext,
  recordCreator,
  touchMember,
} = await import('../src/server/thread-room.mjs');
const get = (me, id) => roomThreads(me).find((t) => t.id === id);
const getMsg = (id) => roomMessages().find((x) => x.id === id);
const setup = (id) => {
  run('INSERT INTO threads VALUES(?,?)', id, id);
  recordCreator(id, alice.name);
};
const error = (fn, status) => assert.throws(fn, (e) => e.status === status);
const task = (id, thread, source, status = 'running', parent = null) =>
  run(
    'INSERT INTO tasks VALUES(?,?,?,?,?,?,?,?,?,?)',
    id,
    thread,
    'neon',
    alice.name,
    status,
    'PRIVATE TASK BODY',
    '{"text":"PRIVATE HANDOFF"}',
    parent,
    Date.now(),
    source,
  );

after(async () => {
  db.close();
  if (saved == null) delete process.env.COLLAB_DATA;
  else process.env.COLLAB_DATA = saved;
  await rm(tmp, { recursive: true, force: true, maxRetries: 4 });
});

test('personal state, role checks, monotone read marks and legacy baseline', () => {
  assert.equal(get(alice, 'general').unread, 0);
  assert.equal(getMsg(legacy).author, 'Bob');
  setup('private-prefs');
  const t = 'private-prefs',
    first = message(t, 'Bob', 'contact example@Alice.dev or @Alice123'),
    second = message(t, 'Bob', 'hello @Alice!'),
    mine = message(t, 'Alice', 'self');
  assert.equal(get(alice, t).unread, 2);
  assert.equal(get(alice, t).mentioned, true);
  act(alice, { thread: t, action: 'pin', value: true });
  act(alice, { thread: t, action: 'archive', value: true });
  assert.equal(get(alice, t).pinned, true);
  assert.equal(get(alice, t).archived, true);
  assert.equal(get(bob, t).archived, false);
  act(alice, { thread: t, action: 'archive', value: false });
  assert.equal(get(alice, t).archived, false);
  act(alice, { thread: t, action: 'read', at: second });
  act(alice, { thread: t, action: 'read', at: first });
  assert.equal(get(alice, t).unread, 0);
  assert.equal(get(alice, t).mentioned, false);
  error(() => act(alice, { thread: t, action: 'read', at: legacy }), 400);
  error(() => act(alice, { thread: t, action: 'pin', value: 'false' }), 400);
  error(() => act(bob, { thread: t, action: 'rename', value: 'bad' }), 403);
  act(alice, { thread: t, action: 'rename', value: 'renamed' });
  assert.equal(get(bob, t).title, 'renamed');
  act(owner, { thread: t, action: 'rename', value: 'renamed again' });
  assert.equal(get(bob, t).createdBy, 'Alice');
  assert.equal(validateReply(t, mine), mine);
  assert.equal(validateReply(t, null), null);
  error(() => validateReply(t, legacy), 400);
  message(t, 'Bob', 'email example@Alice.dev, or @Alice123');
  assert.equal(get(alice, t).mentioned, false);
});

test('member presence and explicit worker ownership, unassigned workers are never guessed', () => {
  const builtins = roomMembers().find((person) => person.role === 'owner').agents;
  assert.deepEqual(
    new Set(builtins),
    new Set(['codex', 'neon', 'hydrogen', 'carbon', 'opus', 'sonnet']),
  );
  assert.ok(!roomMembers().some((p) => p.agents.includes('station')));
  touchMember('aLiCe');
  assert.ok(roomMembers().find((x) => x.name === 'Alice').online);
  error(() => associate(bob, 'station', 'Bob'), 403);
  error(() => associate(owner, 'codex', 'Bob'), 400);
  error(() => associate(owner, 'station', 'unknown'), 400);
  associate(owner, 'STATION', 'bOb');
  assert.deepEqual(roomMembers().find((x) => x.name === 'Bob').agents, ['station']);
  associate(owner, 'station', null);
  assert.ok(!roomMembers().some((p) => p.agents.includes('station')));
  assert.doesNotMatch(JSON.stringify(roomMembers()), /hash|token|bridge/);
});

test('forks map old job and explicit replies, preserve origin and never copy tasks, files or repositories', async () => {
  const t = 'tree';
  setup(t);
  const start = message(t, 'Alice', 'PRIVATE ORIGINAL');
  task('done-task', t, start, 'done');
  const result = message(t, 'neon', 'previous AI answer', 'result', 'job:done-task');
  const third = message(t, 'Bob', 'someone else reply');
  linkReply(third, start);
  linkReply(third, start);
  const later = message(t, 'Bob', 'after cutoff');
  assert.equal(getMsg(result).replyTo, start);
  assert.deepEqual(replyContext(result), { author: 'Alice', text: 'PRIVATE ORIGINAL' });
  assert.deepEqual(replyContext(third), { author: 'Alice', text: 'PRIVATE ORIGINAL' });
  error(() => linkReply(later, later), 400);
  run('INSERT INTO repositories VALUES(?,?,?,?)', t, 'fixture', 'branch', 'rev');
  run(
    'INSERT INTO files VALUES(?,?,?,?,?)',
    'file-fixture',
    t,
    'fixture.txt',
    0,
    'inputs/fixture.txt',
  );
  act(alice, { thread: t, action: 'pin', value: true });
  const req = {
    thread: t,
    action: 'fork',
    at: third,
    value: 'fork',
    nonce: 'fixture-fork',
  };
  const first = act(bob, req);
  assert.deepEqual(act(bob, req), first);
  error(() => act(bob, { ...req, value: 'different' }), 409);
  assert.deepEqual(first, { id: first.id, parentThread: t, forkMessage: third });
  const f = roomMessages().filter((x) => x.thread === first.id);
  assert.deepEqual(
    f.map((x) => x.author),
    ['Alice', 'neon', 'Bob'],
  );
  assert.ok(f.every((x) => x.inherited));
  assert.equal(f[2].replyTo, f[0].id);
  assert.equal(f[1].replyTo, f[0].id);
  assert.equal(f[0].time, getMsg(start).time);
  assert.equal(get(bob, first.id).createdBy, 'Bob');
  assert.equal(get(alice, first.id).unread, 0);
  assert.equal(get(alice, first.id).pinned, false);
  for (const table of ['tasks', 'files', 'repositories'])
    assert.equal(
      one('SELECT count(*) AS n FROM ' + table + ' WHERE thread=?', first.id).n,
      0,
    );
  assert.ok(!(await readdir(tmp)).includes('projects'));
  const nested = act(alice, { thread: first.id, action: 'fork', at: f[2].id });
  const g = roomMessages().filter((x) => x.thread === nested.id);
  assert.ok(g.every((x) => x.originThread === t));
  assert.deepEqual(
    g.map((x) => x.canonicalId),
    [start, result, third],
  );
  assert.equal(g[2].replyTo, g[0].id);
  error(() => withdraw(bob, start), 403);
  error(() => withdraw(alice, g[0].id), 403);
  task('active-source', t, start);
  task('queued-copy', first.id, f[0].id, 'queued');
  task('independent', t, third);
  task('old-handoff', t, result, 'running', 'done-task');
  assert.deepEqual(withdraw(alice, start).sort(), ['active-source', 'queued-copy']);
  for (const id of [start, f[0].id, g[0].id]) {
    assert.ok(getMsg(id).withdrawn);
    assert.notEqual(
      one('SELECT text FROM messages WHERE id=?', id).text,
      'PRIVATE ORIGINAL',
    );
  }
  for (const id of [result, third, f[1].id, g[2].id])
    assert.equal(getMsg(id).withdrawn, false);
  for (const id of ['done-task', 'active-source', 'queued-copy']) {
    const job = one('SELECT * FROM tasks WHERE id=?', id);
    assert.notEqual(job.instruction, 'PRIVATE TASK BODY');
    assert.equal(job.handoff, null);
    assert.equal(job.status, id === 'done-task' ? 'done' : 'cancelled');
  }
  for (const id of ['independent', 'old-handoff'])
    assert.equal(one('SELECT status FROM tasks WHERE id=?', id).status, 'running');
  assert.equal(replyContext(third), null);
  assert.equal(replyContext(g[2].id), null);
  assert.equal(getMsg(result).replyTo, start);
  error(() => validateReply(t, start), 409);
  assert.deepEqual(withdraw(alice, start), []);
  const fresh = act(bob, { thread: nested.id, action: 'fork', at: g[2].id });
  assert.ok(
    roomMessages().find((m) => m.thread === fresh.id && m.canonicalId === start)
      .withdrawn,
  );
});

test('file withdrawals use original ownership, including after nested copies', () => {
  const t = 'file-room';
  setup(t);
  const id = message(t, 'Bob', 'uploaded sample.txt', 'file');
  const f = act(alice, { thread: t, action: 'fork', at: id }),
    copy = roomMessages().find((m) => m.thread === f.id);
  assert.equal(copy.canonicalId, id);
  error(() => withdraw(bob, copy.id), 403);
  error(() => withdraw(owner, id), 403);
  assert.deepEqual(withdraw(bob, id), []);
  assert.ok(getMsg(id).withdrawn && getMsg(copy.id).withdrawn);
  assert.ok(
    rows('SELECT text FROM messages WHERE id IN (?,?)', id, copy.id).every(
      (x) => !x.text.includes('sample.txt'),
    ),
  );
});

test('distinct identities under SQLite NOCASE cannot act as each other', () => {
  account('Éve', 'member');
  account('éve', 'member');
  const t = 'unicode-identity';
  run('INSERT INTO threads VALUES(?,?)', t, t);
  recordCreator(t, 'Éve');
  const id = message(t, 'Éve', 'original'),
    other = { name: 'éve', role: 'member' };
  error(() => withdraw(other, id), 403);
  error(() => act(other, { thread: t, action: 'rename', value: 'unauthorized' }), 403);
});
