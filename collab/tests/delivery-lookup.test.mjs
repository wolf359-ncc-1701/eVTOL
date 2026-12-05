import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('a delivery inquiry uses the requesting member’s actual receipts, with no model generation', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'room-receipts-'));
  process.env.COLLAB_DATA = dir;
  const { db, one, run, message } = await import('../src/server/store.mjs');
  const { queue, claim, finish, prepareSession, effectiveTask } = await import(
    '../src/runtime/jobs.mjs'
  );
  const { upload, attachmentMessages, removeAttachment } = await import(
    '../src/server/attachments.mjs'
  );
  const { roomMessages, linkReply } = await import('../src/server/thread-room.mjs');
  try {
    const thread = 'general',
      agent = 'hydrogen';
    const ask = (who, instruction, quote) => {
      const source = message(thread, who, '@' + agent + ' ' + instruction, 'chat');
      if (quote) linkReply(source, quote);
      const id = queue(thread, agent, who, instruction, null, source);
      return { id, source };
    };
    const check = (q) => {
      assert.equal(claim(agent), null, 'lookup must finish locally');
      assert.equal(one('select status from tasks where id=?', q.id).status, 'done');
      return attachmentMessages(roomMessages()).find((m) => m.taskId === q.id);
    };
    const orig = ask('Ada', '生成 Word 文件');
    const originalTask = claim(agent);
    upload(
      { name: agent },
      thread,
      'confirmed.docx',
      Buffer.from('fixture'),
      orig.source,
      null,
    );
    finish(originalTask, '文件已交付。');
    const origFile = one(
      'select file from chat_attachments a join room_message_meta r on r.id=a.message where r.replyTo=?',
      orig.source,
    ).file;
    const elsewhere = ask('Bo', '说明术语');
    finish(claim(agent), '# 说明');
    const absent = check(ask('Bo', '你的交付文件呢'));
    assert.match(absent.text, /没有|未.*文件/);
    assert.ok(!absent.fileIds?.length);
    const found = check(ask('Ada', '你的交付文件呢'));
    assert.deepEqual(found.fileIds, [origFile]);
    assert.equal(found.kind, 'result');
    const retry = ask('Ada', '补交上次的文件', orig.source);
    const rt = claim(agent);
    assert.equal(rt.id, retry.id);
    assert.equal(effectiveTask(rt).materialSource, orig.source);
    finish(rt, 'test complete', false);

    const again = check(ask('Ada', '交付文件在哪？', orig.source));
    assert.deepEqual(again.fileIds, [origFile]);
    assert.ok(!check(ask('Bo', '交付文件呢', orig.source)).fileIds?.length);
    removeAttachment(found.id);
    assert.ok(
      one('select id from files where id=?', origFile),
      'retracting a reference must not delete original',
    );
    const msg = one(
      'select message from chat_attachments where file=?',
      origFile,
    ).message;
    removeAttachment(msg);
    assert.ok(!check(ask('Ada', '交付文件呢', orig.source)).fileIds?.length);
    upload(
      { name: 'Ada' },
      thread,
      '大创申报书.docx',
      Buffer.from('fixture'),
      null,
      null,
    );
    const revise = ask('Ada', '把这些更新到大创申报书，原有版本在文件列表中。');
    const t = claim(agent);
    assert.deepEqual((await prepareSession(t)).formats, ['docx']);
    finish(t, '# 新版申报书\n\n正文。');
    assert.equal(
      one(
        'select count(*) n from chat_attachments a join room_message_meta r on r.id=a.message where r.replyTo=?',
        revise.source,
      ).n,
      0,
      'finishing a text answer does not export it as Word',
    );
    ask('Ada', '不要生成文件，只讨论如何更新申报书。');
    assert.deepEqual((await prepareSession(claim(agent))).formats, []);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
