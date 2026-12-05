import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const temporary = await mkdtemp(path.join(os.tmpdir(), 'room-artifact-tests-'));
const previousData = process.env.COLLAB_DATA;
process.env.COLLAB_DATA = temporary;
const { db, one, rows, run, message } = await import('../src/server/store.mjs');
const { createTaskArtifact } = await import('../src/server/artifact-receipts.mjs');
const { preview, attachmentMessages, deleteRoomFile } = await import(
  '../src/server/attachments.mjs'
);
const { roomMessages } = await import('../src/server/thread-room.mjs');

after(async () => {
  db.close();
  if (previousData === undefined) delete process.env.COLLAB_DATA;
  else process.env.COLLAB_DATA = previousData;
  await rm(temporary, { recursive: true, force: true, maxRetries: 5 });
});

function createTask(id, mode = 'execute') {
  const source = message('general', '测试人员', '请生成交付文件');
  run(
    'INSERT INTO tasks(id,thread,agent,owner,status,instruction,source) VALUES(?,?,?,?,?,?,?)',
    id,
    'general',
    'neon',
    '测试人员',
    'running',
    '请生成交付文件',
    source,
  );
  run(
    'INSERT INTO task_settings(task,options) VALUES(?,?)',
    id,
    JSON.stringify({ mode }),
  );
  return { id, source };
}

const fileFor = (id) => one('SELECT * FROM files WHERE id=?', id);
const newArtifact = (filename, format, content) => ({ filename, format, content });
const eventsFor = (id) =>
  rows('SELECT event FROM room_activity WHERE task=? ORDER BY seq', id).map((row) =>
    JSON.parse(row.event),
  );

test('writes each supported format through the downloadable attachment store and links the originating task', async () => {
  const task = createTask('formats');
  const fixtures = [
    ['交付说明.docx', 'docx', '# 通知\n正文'],
    ['notes.md', 'md', '# Exact\n'],
    ['readme.txt', 'txt', 'Line one\nLine two'],
    ['values.csv', 'csv', 'name,value\n"two, fields",-3'],
  ];
  for (const [filename, format, content] of fixtures) {
    const callId = 'create-' + format;
    const result = createTaskArtifact(
      task,
      newArtifact(filename, format, content),
      callId,
    );
    const { fileId } = result;
    assert.deepEqual(result, { ok: true, fileId, filename });
    const file = fileFor(fileId);
    assert.equal(file.name, filename);
    const bytes = await readFile(path.join(temporary, 'attachments', fileId));
    assert.deepEqual(
      bytes,
      await readFile(path.join(temporary, 'projects', 'general', file.local)),
    );
    if (format === 'docx') {
      assert.equal(preview(file).kind, 'office');
      assert.match(preview(file).text, /正文/);
    } else if (format !== 'csv') {
      assert.equal(bytes.toString(), content);
    }
    const card = attachmentMessages(roomMessages('general')).find(
      (entry) => entry.fileId === fileId,
    );
    assert.equal(card.replyTo, task.source);
    const events = eventsFor(task.id).filter((event) => event.callId === callId);
    assert.deepEqual(
      events.map((event) => event.type),
      ['tool.start', 'file.write', 'artifact', 'tool.end'],
    );
    assert.equal(events.find((event) => event.type === 'artifact').fileId, fileId);
  }
});

test('durable receipts return the same file and collisions or deletions cannot recreate it', () => {
  const task = createTask('retry');
  const payload = newArtifact('receipt.txt', 'txt', 'Original');
  const first = createTaskArtifact(task, payload, 'same');
  assert.deepEqual(createTaskArtifact({ id: task.id }, payload, 'same'), first);
  const moduleUrl = new URL('../src/server/artifact-receipts.mjs', import.meta.url).href;
  const restarted = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    const {createTaskArtifact} = await import(${JSON.stringify(moduleUrl)});
    const value = createTaskArtifact({id:'retry'},${JSON.stringify(payload)},'same');
    console.log(JSON.stringify(value));
  `,
    ],
    {
      env: { ...process.env, COLLAB_DATA: temporary },
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  assert.deepEqual(JSON.parse(restarted), first);
  assert.throws(
    () => createTaskArtifact(task, { ...payload, content: 'Other' }, 'same'),
    /编号/,
  );
  assert.equal(eventsFor(task.id).filter((event) => event.type === 'artifact').length, 1);
  const owner = one("SELECT name,role FROM persons WHERE role='owner'");
  deleteRoomFile(owner, first.fileId);
  assert.throws(() => createTaskArtifact(task, payload, 'same'), /删除|撤回/);
  assert.equal(fileFor(first.fileId), undefined);
});

test('checks live DB mode and task status, filename, content and finite budget', () => {
  const draft = createTask('plan', 'plan');
  const good = newArtifact('right.txt', 'txt', 'safe');
  assert.throws(
    () => createTaskArtifact({ ...draft, mode: 'execute' }, good, 'valid'),
    /计划/,
  );
  run("UPDATE tasks SET status='done' WHERE id=?", draft.id);
  assert.throws(() => createTaskArtifact(draft, good, 'valid'), /任务/);
  const task = createTask('validation');
  const invalid = [
    { ...good, filename: '../escape.txt' },
    { ...good, filename: 'else.md' },
    { ...good, filename: 'CON.txt' },
    { ...good, filename: 'hidden\u202etxt.txt' },
    { ...good, content: '\u0000' },
    { ...good, content: '界'.repeat(100000) },
  ];
  for (const [index, payload] of invalid.entries()) {
    assert.throws(() => createTaskArtifact(task, payload, 'bad-' + index));
  }
  for (let index = 0; index < 8; index++) {
    assert.ok(
      createTaskArtifact(task, { ...good, filename: index + '.txt' }, 'ok-' + index)
        .fileId,
    );
  }
  assert.throws(() => createTaskArtifact(task, good, 'new'), /上限/);
});

test('CSV quoting, multiline cells and formula protection use logical cells', async () => {
  const task = createTask('csv');
  const content = 'a,b,c\n"=2+2"," @A1",-5\n"comma, quote ""","multiple\nlines","\t+1"';
  const file = createTaskArtifact(task, newArtifact('table.csv', 'csv', content), 'csv');
  const result = await readFile(path.join(temporary, 'attachments', file.fileId), 'utf8');
  assert.match(result, /\x27=2\+2/);
  assert.match(result, /\x27 @A1/);
  assert.match(result, /,-5(?:\r?\n)/);
  assert.match(result, /"comma, quote """/);
  assert.match(result, /"multiple\nlines"/);
  assert.match(result, /\x27\t\+1/);
  assert.throws(
    () =>
      createTaskArtifact(task, newArtifact('broken.csv', 'csv', '"unterminated'), 'bad'),
    /CSV/,
  );
});

test('a receipt failure rolls back attachment records and both byte copies', async () => {
  const task = createTask('rollback');
  const attachmentsPath = path.join(temporary, 'attachments');
  const inputsPath = path.join(temporary, 'projects', 'general', 'inputs');
  const before = [await readdir(attachmentsPath), await readdir(inputsPath)];
  const initialFiles = one('SELECT count(*) n FROM files').n;
  const initialMessages = one('SELECT count(*) n FROM messages').n;
  db.exec(
    "CREATE TRIGGER fail_receipt BEFORE INSERT ON task_artifact_receipts WHEN NEW.task='rollback' BEGIN SELECT RAISE(FAIL,'forced receipt failure'); END",
  );
  try {
    assert.throws(() =>
      createTaskArtifact(task, newArtifact('trial.txt', 'txt', 'secret'), 'rollback'),
    );
  } finally {
    db.exec('DROP TRIGGER fail_receipt');
  }
  assert.equal(one('SELECT count(*) n FROM files').n, initialFiles);
  assert.equal(one('SELECT count(*) n FROM messages').n, initialMessages);
  assert.deepEqual([await readdir(attachmentsPath), await readdir(inputsPath)], before);
  assert.deepEqual(
    eventsFor(task.id).map((event) => [event.type, event.outcome]),
    [
      ['tool.start', 'running'],
      ['tool.end', 'error'],
    ],
  );
});

test(
  'the room download route serves the committed bytes after the store is reopened',
  { timeout: 10000 },
  async () => {
    const task = createTask('download');
    const artifact = createTaskArtifact(
      task,
      newArtifact('下载.txt', 'txt', '可下载的正文\n'),
      'download',
    );
    const probe = createServer();
    probe.listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL('../server.mjs', import.meta.url))],
      {
        env: { ...process.env, PORT: String(port), COLLAB_DATA: temporary },
        windowsHide: true,
        stdio: 'ignore',
      },
    );
    const ended = once(child, 'exit');
    try {
      const base = 'http://127.0.0.1:' + port;
      for (let attempt = 0; attempt < 80; attempt++) {
        if (
          await fetch(base + '/health')
            .then((response) => response.ok)
            .catch(() => false)
        )
          break;
        assert.equal(child.exitCode, null);
        await delay(30);
      }
      const download = base + '/api/files/' + artifact.fileId;
      assert.equal((await fetch(download)).status, 401);
      const key = (await readFile(path.join(temporary, 'owner.key'), 'utf8')).trim();
      const response = await fetch(download, {
        headers: { Authorization: 'Bearer ' + key },
      });
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-disposition'), /^attachment/);
      assert.equal(await response.text(), '可下载的正文\n');
    } finally {
      child.kill();
      await ended;
    }
  },
);
