import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'room-files-'));
process.env.COLLAB_DATA = path.join(temp, 'state');
const { db, run, workspace, publish } = await import('../src/server/store.mjs');
after(() => {
  db.close();
  fs.rmSync(temp, { recursive: true, force: true });
});
function room(id) {
  run('INSERT INTO threads VALUES(?,?)', id, id);
  return workspace(id);
}
function git(cwd, ...args) {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-C', cwd, ...args],
    { encoding: 'utf8', windowsHide: true },
  ).trim();
}
const open = async (thread, instruction = '解释温度传感器的测量原理') =>
  (await import('../src/runtime/workspace-access.mjs')).roomWorkspace({
    thread,
    instruction,
  });
test('automatically supplies project context, opens pinned source, searches and pages files', async () => {
  const r = room('alpha'),
    repo = path.join(r, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  const files = {
    'src/gauge.py': '# 温度传感器使用铂电阻测量。',
    'docs/report.md': '温度传感器的现场观测数据',
    'src/keys.mjs': 'export const v="DO_NOT_SHARE"',
    'src/.inside.md': 'HIDDEN',
    'config.py': 'CONF_LEAK',
    'src/settings.js': 'PRIVATE_SETTINGS',
    'src/notes.md': 'API_KEY = "SENSITIVE-CONTENT"',
    'vendor/lib.txt': 'VENDORED',
    'docs/large.md': 'x'.repeat(600_000),
  };
  for (const [name, s] of Object.entries(files)) {
    const f = path.join(repo, name);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, s);
  }
  git(repo, 'add', '-f', '.');
  git(repo, 'commit', '-qm', 'fixture');
  const rev = git(repo, 'rev-parse', 'HEAD');
  run(
    'INSERT INTO repositories VALUES(?,?,?,?)',
    'alpha',
    'https://github.com/example/test.git',
    'main',
    rev,
  );
  fs.writeFileSync(path.join(repo, 'src', 'gauge.py'), 'UNCOMMITTED');
  fs.writeFileSync(path.join(repo, 'untracked.md'), 'UNTRACKED');
  publish('alpha', '读数.txt', Buffer.from('测量者甲的记录'));
  publish('alpha', '读数.txt', Buffer.from('测量者乙的记录'));
  fs.writeFileSync(path.join(r, 'outputs', '日志.md'), '温度传感器已经完成校准');
  const w = await open('alpha');
  assert.match(w.overview, /温度传感器的现场观测数据|铂电阻测量/);
  assert.match(w.overview, /outputs\/日志.md/);
  assert.ok(w.overview.includes(rev.slice(0, 12)));
  const filesList = await w.list('inputs/');
  const paths = filesList.match(/inputs\/[a-f0-9]{8}-读数.txt/g);
  assert.equal(paths?.length, 2);
  assert.deepEqual(
    new Set(await Promise.all(paths.map((p) => w.read(p)))),
    new Set(['测量者甲的记录', '测量者乙的记录']),
  );
  assert.equal(await w.read('repo/src/gauge.py', { offset: 2, length: 5 }), '温度传感器');
  assert.match(await w.search('铂电阻'), /repo\/src\/gauge.py/);
  assert.doesNotMatch(
    w.overview,
    /SENSITIVE-CONTENT|UNTRACKED|UNCOMMITTED|VENDORED|DO_NOT_SHARE/,
  );
  for (const p of [
    'repo/src/keys.mjs',
    'repo/src/settings.js',
    'repo/config.py',
    'repo/src/.inside.md',
    'repo/src/notes.md',
    'repo/untracked.md',
    'repo/vendor/lib.txt',
    'repo/docs/large.md',
    'repo/../.git/config',
    'C:\\Windows\\win.ini',
    '/etc/hosts',
  ])
    await assert.rejects(() => w.read(p));
});
test('explicit latest reads only the registered GitHub branch and verified blobs, without changing the checkout', async (t) => {
  const r = room('online'),
    repo = path.join(r, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, 'README.md'), 'old snapshot');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'local');
  const local = git(repo, 'rev-parse', 'HEAD'),
    sha = 'a'.repeat(40),
    tree = 'b'.repeat(40),
    s = Buffer.from('Latest calibrated value is 32.'),
    id = createHash('sha1')
      .update('blob ' + s.length + '\0')
      .update(s)
      .digest('hex');
  run(
    'INSERT INTO repositories VALUES(?,?,?,?)',
    'online',
    'https://github.com/example/test.git',
    'feature/report',
    local,
  );
  const priorToken = process.env.COLLAB_GITHUB_READ_TOKEN;
  process.env.COLLAB_GITHUB_READ_TOKEN = 'fixture-read-token';
  t.after(() => {
    if (priorToken === undefined) delete process.env.COLLAB_GITHUB_READ_TOKEN;
    else process.env.COLLAB_GITHUB_READ_TOKEN = priorToken;
  });
  const calls = [];
  let corrupt = false;
  const f = t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(options.redirect, 'error');
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization, 'Bearer fixture-read-token');
    calls.push(url);
    if (url.pathname.endsWith('/commits')) {
      assert.equal(url.searchParams.get('sha'), 'feature/report');
      return Response.json([{ sha, commit: { tree: { sha: tree } } }]);
    }
    if (url.pathname.endsWith('/git/trees/' + tree))
      return Response.json({
        sha: tree,
        truncated: false,
        tree: [
          {
            type: 'blob',
            mode: '100644',
            path: 'src/calibrated.py',
            size: s.length,
            sha: id,
          },
        ],
      });
    if (url.pathname.endsWith('/git/blobs/' + id))
      return new Response(corrupt ? Buffer.alloc(s.length, 65) : s);
    throw Error('unexpected request');
  });
  assert.match((await open('online', '请根据已有仓库整理文档')).overview, /old snapshot/);
  assert.equal(calls.length, 0);
  const fresh = await open('online', '请根据最新远端仓库整理文档');
  assert.match(fresh.overview, /Latest calibrated value/);
  assert.match(fresh.overview, /已核验.*GitHub/);
  assert.ok(fresh.overview.includes(sha));
  assert.equal(await fresh.read('repo/src/calibrated.py'), s.toString());
  assert.equal(git(repo, 'rev-parse', 'HEAD'), local);
  assert.equal(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), 'old snapshot');
  corrupt = true;
  await assert.rejects(() => open('online', '查阅最新远端仓库'), /未能读取或校验/);
  f.mock.mockImplementation(
    async () => new Response('network details must not escape', { status: 403 }),
  );
  await assert.rejects(
    () => open('online', '同步远端仓库'),
    (e) =>
      e.message.includes('未能核验') &&
      e.message.includes(local.slice(0, 12)) &&
      !e.message.includes('network details'),
  );
});
test('a SHA-256 GitHub repository verifies object bytes using its object format', async (t) => {
  const { githubSnapshot } = await import('../src/server/github-snapshot.mjs'),
    bytes = Buffer.from('Synthetic SHA-256 project'),
    head = 'a'.repeat(64),
    tree = 'b'.repeat(64);
  const id = createHash('sha256')
    .update('blob ' + bytes.length + '\0')
    .update(bytes)
    .digest('hex');
  let body = bytes;
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.includes('/commits?'))
      return Response.json([{ sha: head, commit: { tree: { sha: tree } } }]);
    if (url.endsWith('/trees/' + tree + '?recursive=1'))
      return Response.json({
        sha: tree,
        truncated: false,
        tree: [
          {
            type: 'blob',
            mode: '100644',
            path: 'README.md',
            size: bytes.length,
            sha: id,
          },
        ],
      });
    assert.ok(url.endsWith('/blobs/' + id));
    return new Response(body);
  });
  const snap = await githubSnapshot(
    { url: 'https://github.com/example/test.git', branch: 'main' },
    null,
  );
  assert.equal(await snap.read(snap.all[0]), bytes.toString());
  body = Buffer.alloc(bytes.length, 65);
  await assert.rejects(() => snap.read(snap.all[0]));
});
test('workspace links are refused at listing and opening, including a replacement after listing', async () => {
  const r = room('beta'),
    other = room('gamma'),
    original = path.join(other, 'outputs', 'other.md'),
    dir = path.join(r, 'outputs');
  fs.writeFileSync(original, 'OTHER_ROOM');
  fs.linkSync(original, path.join(dir, 'hard.md'));
  fs.mkdirSync(path.join(dir, 'nested'));
  fs.writeFileSync(path.join(dir, 'nested', 'deep.txt'), 'local nested file');
  fs.writeFileSync(path.join(dir, 'replace.md'), 'before');
  fs.symlinkSync(path.join(other, 'outputs'), path.join(dir, 'foreign'), 'junction');
  const w = await open('beta', '看一下本地工作区'),
    list = await w.list();
  assert.doesNotMatch(list, /hard\.md|foreign/);
  assert.equal(await w.read('outputs/nested/deep.txt'), 'local nested file');
  fs.unlinkSync(path.join(dir, 'replace.md'));
  fs.linkSync(original, path.join(dir, 'replace.md'));
  for (const p of [
    'outputs/replace.md',
    'outputs/foreign/other.md',
    'outputs/../gamma/outputs/other.md',
    'outputs\\foreign\\other.md',
  ])
    await assert.rejects(() => w.read(p));
  await assert.rejects(() => open('beta', '根据远端仓库重写方案'), /本讨论尚未连接仓库/);
});
