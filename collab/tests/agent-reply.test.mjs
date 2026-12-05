import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';

test(
  'human mention, quoted worker input, agent response, recall and release in an isolated room',
  { timeout: 20000 },
  async () => {
    const data = await mkdtemp(join(tmpdir(), 'room-quote-')),
      probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const port = probe.address().port;
    await new Promise((r) => probe.close(r));
    assert.notEqual(port, 8787);
    const base = 'http://127.0.0.1:' + port,
      child = spawn(
        process.execPath,
        [fileURLToPath(new URL('../server.mjs', import.meta.url))],
        {
          env: { ...process.env, PORT: String(port), COLLAB_DATA: data },
          stdio: 'ignore',
          windowsHide: true,
        },
      );
    const ended = once(child, 'exit');
    try {
      let ok = false;
      for (let i = 0; !ok && i < 60; i++) {
        ok = await fetch(base + '/health').then(
          (r) => r.ok,
          () => false,
        );
        if (!ok) await pause(70);
      }
      assert.ok(ok);
      const owner = (await readFile(join(data, 'owner.key'), 'utf8')).trim();
      async function api(token, route, payload) {
        const r = await fetch(base + '/api/' + route, {
          method: payload ? 'POST' : 'GET',
          headers: {
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json',
          },
          body: payload ? JSON.stringify(payload) : undefined,
        });
        assert.equal(r.status, 200, route);
        return r.json();
      }
      const member = (await api(owner, 'invite', { name: 'Éve', role: 'member' })).token;
      const worker = (
        await api(owner, 'invite', { name: 'synth', role: 'worker', member: 'Éve' })
      ).token;
      const capabilities = {
        runtime: 4,
        artifactTools: true,
        roomReader: 1,
        nativeTools: true,
        adapter: 'model',
        capabilities: {},
      };
      const first = await api(owner, 'messages', {
        text: '@Éve 请核对尺寸',
        thread: 'general',
        nonce: 'first',
      });
      assert.equal(first.job, null);
      const ask = await api(member, 'messages', {
        text: '@synth 使用引用中的说明',
        thread: 'general',
        nonce: 'ask',
        replyTo: first.id,
      });
      assert.ok(ask.job);
      const task = (await api(worker, 'worker/claim', capabilities)).task;
      assert.equal(task.id, ask.job);
      assert.match(task.instruction, /请核对尺寸/);
      await api(worker, 'worker/finish', { id: task.id, text: '已核对。' });
      const state = await api(member, 'state');
      assert.ok(state.release.changes.length);
      assert.equal(state.tasks.length, 1);
      const reply = state.messages.find((m) => m.author === 'synth');
      assert.equal(reply.replyTo, ask.id);
      assert.equal(state.messages.find((m) => m.id === ask.id).replyTo, first.id);
      await api(member, 'withdraw', { id: ask.id });
      const after = await api(owner, 'state');
      assert.ok(after.messages.find((m) => m.id === ask.id).withdrawn);
      assert.equal(after.messages.find((m) => m.id === reply.id).text, '已核对。');
      assert.equal(after.tasks[0].status, 'done');

      const old = await api(member, 'messages', {
        text: '@synth 生成 Word 文件',
        thread: 'general',
        nonce: 'historical',
      });
      const legacy = (await api(worker, 'worker/claim', capabilities)).task;
      assert.equal(legacy.id, old.job);
      const control = '{"room_read":"资料.txt"}\n我需要先读取资料。';
      const original = Buffer.from('historical file bytes');
      await mkdir(join(data, 'attachments'), { recursive: true });
      await writeFile(join(data, 'attachments', 'historical-doc'), original);
      const db = new DatabaseSync(join(data, 'room.sqlite'));
      try {
        db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(legacy.id);
        const fileMessage = db
          .prepare(
            "INSERT INTO messages(thread,author,text,time,kind) VALUES('general','synth','旧交付.docx',?,'file')",
          )
          .run(new Date().toISOString()).lastInsertRowid;
        const historical = db
          .prepare(
            "INSERT INTO messages(thread,author,text,time,kind,nonce) VALUES('general','synth',?,?,'result',?)",
          )
          .run(control, new Date().toISOString(), 'job:' + legacy.id).lastInsertRowid;
        db.prepare(
          "INSERT INTO files VALUES('historical-doc','general','旧交付.docx',?,'inputs/old.docx')",
        ).run(original.length);
        db.prepare("INSERT INTO chat_attachments VALUES(?,'historical-doc')").run(
          fileMessage,
        );
        db.prepare(
          "INSERT INTO room_activity(task,label,kind,time,event) VALUES(?,'已生成文件','action',?,?)",
        ).run(
          legacy.id,
          new Date().toISOString(),
          JSON.stringify({ type: 'artifact', outcome: 'ok', fileId: 'historical-doc' }),
        );
        const reopened = await api(member, 'state');
        const result = reopened.messages.find((m) => m.id === Number(historical));
        assert.equal(result.invalidDelivery, true);
        assert.doesNotMatch(result.text, /room_read/);
        assert.equal(reopened.tasks.find((t) => t.id === legacy.id).status, 'failed');
        assert.equal(reopened.tasks.find((t) => t.id === task.id).status, 'done');
        assert.equal(
          reopened.files.find((f) => f.id === 'historical-doc').invalidDelivery,
          true,
        );
        const download = await fetch(base + '/api/files/historical-doc', {
          headers: { Authorization: 'Bearer ' + member },
        });
        assert.equal(download.status, 200);
        assert.deepEqual(Buffer.from(await download.arrayBuffer()), original);
        assert.equal(
          db.prepare('SELECT text FROM messages WHERE id=?').get(historical).text,
          control,
        );
        assert.equal(
          db.prepare('SELECT status FROM tasks WHERE id=?').get(legacy.id).status,
          'done',
        );
        const fork = await api(member, 'thread-action', {
          thread: 'general',
          action: 'fork',
          at: Number(historical),
          value: '历史交付分支',
          nonce: 'historical-fork',
        });
        const branched = await api(member, 'state');
        const inherited = branched.messages.find(
          (m) => m.thread === fork.id && m.canonicalId === Number(historical),
        );
        assert.equal(inherited.invalidDelivery, true);
        assert.equal(inherited.taskId, null);
        assert.equal(
          branched.messages.find(
            (m) => m.thread === fork.id && m.canonicalId === Number(fileMessage),
          ).fileId,
          'historical-doc',
        );
        assert.equal(
          branched.files.find((f) => f.id === 'historical-doc').thread,
          'general',
        );
      } finally {
        db.close();
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await ended;
      await rm(data, { recursive: true, force: true, maxRetries: 3 });
    }
  },
);
