import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, access } from 'node:fs/promises';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { office, zip } from './office-fixture.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import os from 'node:os';

// store opens and migrates on import. Never load it until a fresh data directory exists.
const tmp = await mkdtemp(path.join(os.tmpdir(), 'room-attachment-tests-')),
  old = process.env.COLLAB_DATA;
process.env.COLLAB_DATA = tmp;
const { db, data, run, one, rows, message } = await import('../src/server/store.mjs');
assert.equal(data, tmp);
const { upload, preview, attachmentMessages, removeAttachment } = await import(
  '../src/server/attachments.mjs'
);
const { applyThreadAction, roomMessages, withdraw } = await import(
  '../src/server/thread-room.mjs'
);
const owner = { ...one("SELECT name,role FROM persons WHERE role='owner'") };
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9kAAAAASUVORK5CYII=',
  'base64',
);
const file = (id) => one('SELECT * FROM files WHERE id=?', id);
const snippet = (name, buf) =>
  preview(file(upload(owner, 'general', name, Buffer.from(buf), null, null).id));
test('uploader can delete their own file, host can remove legacy and agent files, other people cannot', async () => {
  const { roomFiles, deleteRoomFile } = await import('../src/server/attachments.mjs');
  const { publish } = await import('../src/server/store.mjs');
  const alice = { name: 'file-alice', role: 'member' },
    bob = { name: 'file-bob', role: 'member' };
  const a = upload(
    alice,
    'general',
    'shared.txt',
    Buffer.from('own'),
    null,
    'file-deletion-test',
  );
  const bot = upload(
    { name: 'codex' },
    'general',
    'shared.txt',
    Buffer.from('agent output'),
    null,
    null,
  );
  const legacy = publish('general', 'shared.txt', Buffer.from('legacy'));
  const flags = (me) => new Map(roomFiles(me).map((f) => [f.id, f.canDelete]));
  assert.equal(flags(alice).get(a.id), true);
  assert.equal(flags(bob).get(a.id), false);
  for (const id of [bot.id, legacy]) {
    assert.equal(flags(alice).get(id), false);
    assert.equal(flags(owner).get(id), true);
  }
  for (const id of [a.id, legacy, bot.id])
    assert.throws(
      () => deleteRoomFile(bob, id),
      (e) => e.status === 403,
    );
  assert.throws(
    () => deleteRoomFile({ name: alice.name, role: 'worker' }, a.id),
    (e) => e.status === 403,
  );
  deleteRoomFile(alice, a.id);
  assert.equal(file(a.id), undefined);
  assert.ok(file(bot.id));
  assert.ok(roomMessages().find((m) => m.id === a.messageId).withdrawn);
  const legacyCopy = path.join(data, 'projects', 'general', file(legacy).local);
  deleteRoomFile(owner, legacy);
  assert.equal(file(legacy), undefined);
  await assert.rejects(access(legacyCopy));
  deleteRoomFile(owner, bot.id);
  assert.ok(roomMessages().find((m) => m.id === bot.messageId).withdrawn);
  assert.throws(
    () => deleteRoomFile(owner, bot.id),
    (e) => e.status === 404,
  );
});
after(async () => {
  db.close();
  if (old == null) delete process.env.COLLAB_DATA;
  else process.env.COLLAB_DATA = old;
  await rm(tmp, { recursive: true, force: true, maxRetries: 5 });
});

// Create standards-based OPC packages with a ZIP central directory, CRCs, content types,
// relationships and document parts. These fixtures exercise both STORE and DEFLATE.
test('upload nonce deduplicates one chat card, references, file metadata and byte copies', async () => {
  const source = message('general', owner.name, 'source'),
    body = Buffer.from('unique attachment fixture');
  const a = upload(owner, 'general', 'notes.txt', body, source, 'one-upload');
  const b = upload(owner, 'general', 'notes.txt', body, source, 'one-upload');
  assert.deepEqual(a, b);
  assert.equal(one('SELECT count(*) n FROM chat_attachments WHERE file=?', a.id).n, 1);
  const mapped = attachmentMessages(roomMessages()).filter((m) => m.fileId === a.id);
  assert.equal(mapped.length, 1);
  assert.equal(mapped[0].replyTo, source);
  assert.equal(mapped[0].id, a.messageId);
  const f = file(a.id);
  assert.deepEqual(await readFile(path.join(tmp, 'attachments', a.id)), body);
  assert.deepEqual(await readFile(path.join(tmp, 'projects', 'general', f.local)), body);
  assert.throws(
    () => upload(owner, 'general', 'else.txt', body, null, 'one-upload'),
    (e) => e.status === 409,
  );
  const other = upload(owner, 'general', 'notes.txt', body, null, 'different-upload');
  assert.notEqual(other.id, a.id);
});

test('Office member extraction for genuine minimal OPC ZIP packages', () => {
  for (const [ext, expected, mime] of [
    [
      'docx',
      'Word & text',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ],
    [
      'xlsx',
      'Sheet label · 42',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ],
    [
      'pptx',
      'Slide caption',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    ],
  ])
    for (const method of [0, 8]) {
      const doc = snippet('example.' + ext, office(ext, method));
      assert.equal(doc.kind, 'office');
      assert.equal(doc.text, expected);
      assert.equal(doc.mime, mime);
      assert.equal(doc.truncated, false);
      assert.equal(doc.url, undefined);
    }
});

test('a ZIP with an Office-looking part or the wrong Office extension stays generic', () => {
  const zipOnly = zip({ 'word/document.xml': '<w:t>ordinary ZIP contents</w:t>' }, 8);
  for (const file of [zipOnly, office('xlsx')]) {
    const result = snippet('renamed.docx', file);
    assert.equal(result.kind, 'other');
    assert.equal(result.mime, 'application/octet-stream');
    assert.equal(result.url, undefined);
  }
});

test('active source formats remain inert text and binary formats are sniffed', () => {
  const src = '<html><script>/* fixture */</script></html>';
  for (const name of [
    'source.html',
    'source.svg',
    'source.js',
    'source.py',
    'source.md',
    'source.png',
  ]) {
    const v = snippet(name, src);
    assert.equal(v.kind, 'text');
    assert.equal(v.mime, 'text/plain');
    assert.equal(v.text, src);
    assert.equal(v.url, undefined);
  }
  assert.equal(snippet('renamed.bin', png).mime, 'image/png');
  const utf16 = Buffer.concat([
    Buffer.from([255, 254]),
    Buffer.from('中文段落', 'utf16le'),
  ]);
  assert.equal(snippet('utf16.txt', utf16).text, '中文段落');
  const large = snippet('long.txt', 'Z'.repeat(65535) + '你'.repeat(8));
  assert.equal(large.truncated, true);
  assert.doesNotMatch(large.text, /\uFFFD/);
  const arbitrary = Buffer.from([0xff, 0, 0x99, 0xe8, 0x9c, 1, 0, 0, 0xfe]);
  assert.equal(snippet('looks-like.docx', arbitrary).kind, 'other');
  assert.equal(snippet('unrecognized.bin', arbitrary).url, undefined);
  assert.equal(snippet('damaged.docx', Buffer.from([80, 75, 3, 4, 0, 0])).kind, 'other');
});

test('image, document, audio and video signatures are mapped to media previews', () => {
  const cases = [
    ['png', png, 'image/png'],
    ['jpg', Buffer.from([255, 216, 255, 224]), 'image/jpeg'],
    ['gif', Buffer.from('GIF89a'), 'image/gif'],
    ['webp', Buffer.from('RIFF....WEBP'), 'image/webp'],
    ['avif', Buffer.from('....ftypavif'), 'image/avif'],
    [
      'pdf',
      Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF'),
      'application/pdf',
    ],
    ['wav', Buffer.from('RIFF....WAVE'), 'audio/wav'],
    ['mp3', Buffer.from('ID3'), 'audio/mpeg'],
    ['flac', Buffer.from('fLaC'), 'audio/flac'],
    ['ogg', Buffer.from('OggS'), 'audio/ogg'],
    ['ogv', Buffer.from('OggS'), 'video/ogg'],
    ['m4a', Buffer.from('....ftypisom'), 'audio/mp4'],
    ['mp4', Buffer.from('....ftypisom'), 'video/mp4'],
    ['webm', Buffer.from([26, 69, 223, 163, 0]), 'video/webm'],
  ];
  for (const [type, bytes, mime] of cases) {
    const v = snippet('fixture.' + type, bytes);
    assert.equal(v.mime, mime);
    assert.match(v.url, /^\/api\/media\/[\w-]+$/);
  }
});

test('branch attachment references are canonical and original withdrawal invalidates all layers', async () => {
  const item = upload(
    owner,
    'general',
    'withdraw.txt',
    Buffer.from('private file bytes'),
    null,
    'one-withdraw',
  );
  const f = file(item.id),
    branch = applyThreadAction(owner, {
      thread: 'general',
      action: 'fork',
      at: item.messageId,
      value: 'first',
    });
  const forkMsg = attachmentMessages(roomMessages()).find(
    (m) => m.thread === branch.id && m.fileId === item.id,
  );
  assert.equal(forkMsg.canonicalId, item.messageId);
  assert.equal(forkMsg.inherited, true);
  const deeper = applyThreadAction(owner, {
    thread: branch.id,
    action: 'fork',
    at: forkMsg.id,
    value: 'second',
  });
  const nested = attachmentMessages(roomMessages()).find(
    (m) => m.thread === deeper.id && m.fileId === item.id,
  );
  assert.ok(nested);
  assert.equal(
    rows('SELECT id FROM files WHERE thread IN (?,?)', branch.id, deeper.id).length,
    0,
  );
  assert.throws(
    () => withdraw(owner, forkMsg.id),
    (e) => e.status === 403,
  );
  withdraw(owner, item.messageId);
  removeAttachment(item.messageId);
  removeAttachment(item.messageId);
  assert.equal(file(item.id), undefined);
  const copies = attachmentMessages(roomMessages()).filter(
    (m) => m.canonicalId === item.messageId,
  );
  assert.equal(copies.length, 3);
  assert.ok(copies.every((m) => m.withdrawn && m.fileId === null));
  for (const p of [
    path.join(tmp, 'attachments', item.id),
    path.join(tmp, 'projects', 'general', f.local),
  ])
    await assert.rejects(access(p), (e) => e.code === 'ENOENT');
  assert.throws(
    () =>
      upload(
        owner,
        'general',
        'withdraw.txt',
        Buffer.from('private file bytes'),
        null,
        'one-withdraw',
      ),
    (e) => e.status === 410,
  );
  assert.equal(
    one(
      'SELECT name FROM upload_receipts WHERE author=? AND nonce=?',
      owner.name,
      'one-withdraw',
    ).name,
    null,
  );
  assert.equal(file(item.id), undefined);
  assert.equal(one("SELECT count(*) n FROM files WHERE name='withdraw.txt'").n, 0);
});

test(
  'real loopback HTTP server protects preview, download and byte ranges, including after withdrawal',
  { timeout: 30000 },
  async () => {
    const isolated = await mkdtemp(path.join(os.tmpdir(), 'room-media-http-')),
      probe = createServer();
    probe.listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const port = probe.address().port;
    await new Promise((r) => probe.close(r));
    assert.notEqual(port, 8787);
    const base = 'http://127.0.0.1:' + port,
      server = fileURLToPath(new URL('../server.mjs', import.meta.url));
    const child = spawn(process.execPath, [server], {
      env: { ...process.env, PORT: String(port), COLLAB_DATA: isolated },
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    const ended = once(child, 'exit');
    try {
      let up = false;
      for (let i = 0; i < 100 && !up; i++) {
        up = await fetch(base + '/health')
          .then((r) => r.ok)
          .catch(() => false);
        if (!up) {
          assert.equal(child.exitCode, null, 'isolated server exited during startup');
          await delay(45);
        }
      }
      assert.ok(up);
      const token = (await readFile(path.join(isolated, 'owner.key'), 'utf8')).trim();
      const auth = { Authorization: 'Bearer ' + token },
        post = (url, v) =>
          fetch(base + url, {
            method: 'POST',
            headers: { ...auth, 'Content-Type': 'application/json' },
            body: JSON.stringify(v),
          });
      const args = '/api/files?thread=general&name=image.png&nonce=http-id';
      const uploaded = await fetch(base + args, {
        method: 'POST',
        headers: auth,
        body: png,
      });
      assert.equal(uploaded.status, 200);
      const a = await uploaded.json();
      const duplicate = await fetch(base + args, {
        method: 'POST',
        headers: auth,
        body: png,
      });
      assert.deepEqual(await duplicate.json(), a);
      const invite = await post('/api/invite', { name: 'range-worker', role: 'worker' });
      assert.equal(invite.status, 200);
      const worker = (await invite.json()).token;
      const peer = (
        await (await post('/api/invite', { name: 'test-peer', role: 'member' })).json()
      ).token;
      const fileState = async (token) =>
        (
          await (
            await fetch(base + '/api/state', {
              headers: { Authorization: 'Bearer ' + token },
            })
          ).json()
        ).files;
      assert.equal((await fileState(token)).find((f) => f.id === a.id).canDelete, true);
      assert.equal((await fileState(peer)).find((f) => f.id === a.id).canDelete, false);
      const apiDelete = (bearer, id) =>
        fetch(base + '/api/files/delete', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}),
          },
          body: JSON.stringify({ id, role: 'owner' }),
        });
      for (const [bearer, status] of [
        [null, 401],
        [worker, 403],
        [peer, 403],
      ])
        assert.equal((await apiDelete(bearer, a.id)).status, status);
      const extra = await (
        await fetch(base + '/api/files?thread=general&name=extras.txt', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + peer },
          body: 'example',
        })
      ).json();
      assert.equal((await apiDelete(token, extra.id)).status, 200);
      for (const prefix of ['files', 'preview', 'media'])
        assert.equal(
          (await fetch(base + '/api/' + prefix + '/' + extra.id, { headers: auth }))
            .status,
          404,
        );
      assert.ok(!(await fileState(peer)).some((f) => f.id === extra.id));
      const paths = ['/api/preview/', '/api/media/', '/api/files/'].map((p) => p + a.id);
      for (const api of paths) {
        assert.equal((await fetch(base + api)).status, 401);
        assert.equal(
          (await fetch(base + api, { headers: { Authorization: 'Bearer ' + worker } }))
            .status,
          403,
        );
      }
      const [previewPath, mediaPath, downloadPath] = paths;
      assert.equal(
        (await (await fetch(base + previewPath, { headers: auth })).json()).mime,
        'image/png',
      );
      const download = await fetch(base + downloadPath, { headers: auth });
      assert.equal(download.status, 200);
      assert.match(download.headers.get('content-disposition'), /^attachment/);
      assert.deepEqual(Buffer.from(await download.arrayBuffer()), png);
      const full = await fetch(base + mediaPath, { headers: auth });
      assert.equal(full.status, 200);
      assert.equal(full.headers.get('x-content-type-options'), 'nosniff');
      assert.match(full.headers.get('content-security-policy'), /sandbox/);
      assert.deepEqual(Buffer.from(await full.arrayBuffer()), png);
      for (const [range, lo, hi] of [
        ['bytes=2-6', 2, 6],
        ['bytes=4-', 4, png.length - 1],
        ['bytes=-4', png.length - 4, png.length - 1],
      ]) {
        const r = await fetch(base + mediaPath, { headers: { ...auth, Range: range } });
        assert.equal(r.status, 206);
        assert.equal(
          r.headers.get('content-range'),
          'bytes ' + lo + '-' + hi + '/' + png.length,
        );
        assert.deepEqual(Buffer.from(await r.arrayBuffer()), png.subarray(lo, hi + 1));
      }
      for (const range of ['bytes=9999-', 'bytes=-0', 'bytes=3-2', 'bytes=0-1,3-4']) {
        const r = await fetch(base + mediaPath, { headers: { ...auth, Range: range } });
        assert.equal(r.status, 416);
        assert.equal(r.headers.get('content-range'), 'bytes */' + png.length);
      }
      const text = await (
        await fetch(base + '/api/files?thread=general&name=a.html', {
          method: 'POST',
          headers: auth,
          body: '<h1>sample</h1>',
        })
      ).json();
      assert.equal(
        (await fetch(base + '/api/media/' + text.id, { headers: auth })).status,
        415,
      );
      const officeBytes = office('docx');
      const doc = await (
        await fetch(base + '/api/files?thread=general&name=sample.docx', {
          method: 'POST',
          headers: auth,
          body: officeBytes,
        })
      ).json();
      const officePreview = await (
        await fetch(base + '/api/preview/' + doc.id, { headers: auth })
      ).json();
      assert.equal(
        officePreview.mime,
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      );
      assert.equal(
        (await fetch(base + '/api/media/' + doc.id, { headers: auth })).status,
        415,
      );
      const officeDownload = await fetch(base + '/api/files/' + doc.id, {
        headers: auth,
      });
      assert.equal(
        officeDownload.headers.get('content-type'),
        'application/octet-stream',
      );
      assert.match(officeDownload.headers.get('content-disposition'), /^attachment/);
      assert.deepEqual(Buffer.from(await officeDownload.arrayBuffer()), officeBytes);
      assert.equal((await post('/api/withdraw', { id: a.messageId })).status, 200);
      for (const api of paths)
        assert.equal((await fetch(base + api, { headers: auth })).status, 404);
      assert.equal(
        (await fetch(base + args, { method: 'POST', headers: auth, body: png })).status,
        410,
      );
      // A missing blob in this fixture simulates an ordinary filesystem read failure.
      // Either an HTTP error or an interrupted response is acceptable. Other requests must work.
      assert.match(text.id, /^[\w-]+$/);
      await rm(path.join(isolated, 'attachments', text.id));
      const delivered = await fetch(base + '/api/files/' + text.id, { headers: auth })
        .then(async (r) => {
          if (!r.ok) return false;
          return (await r.arrayBuffer()).byteLength > 0;
        })
        .catch(() => false);
      assert.equal(delivered, false);
      assert.equal((await fetch(base + '/health')).status, 200);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await ended;
      await rm(isolated, { recursive: true, force: true, maxRetries: 5 });
    }
  },
);
