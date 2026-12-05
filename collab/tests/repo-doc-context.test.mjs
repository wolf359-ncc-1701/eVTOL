import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-repo-docs-'));
process.env.COLLAB_DATA = path.join(dir, 'room');
const { db, run, workspace } = await import('../src/server/store.mjs');
after(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
const git = (cwd, ...args) =>
  execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-C', cwd, ...args],
    { encoding: 'utf8', windowsHide: true },
  ).trim();
const ask = async (thread, instruction = '根据远端仓库，优化重写申报书立项依据') =>
  (await import('../src/server/repo-doc-context.mjs')).repositoryDocs({
    thread,
    instruction,
  });
function room(id) {
  run('INSERT INTO threads VALUES(?,?)', id, id);
  return workspace(id);
}
function init(where, files) {
  fs.mkdirSync(where, { recursive: true });
  git(where, 'init', '-q');
  for (const [name, text] of Object.entries(files)) {
    const p = path.join(where, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  }
  git(where, 'add', '-f', '.');
  git(where, 'commit', '-qm', 'fixture');
  return git(where, 'rev-parse', 'HEAD');
}
test('only explicitly requested, registered, committed documentation is supplied', async () => {
  const repo = path.join(room('saved'), 'repo');
  const rev = init(repo, {
    'README.md': 'Committed overview',
    'docs/研究.md': '普通背景。\n\n'.repeat(900) + '立项依据：温度梯度实验记录。',
    'docs/.hidden/readme.md': 'HIDDEN_CANARY',
    'docs/credentials.md': 'CREDENTIAL_CANARY',
    'docs/setup.md': 'api_key = "TOKEN_CANARY"',
    'docs/deploy.txt': ['-----BEGIN', 'PRIVATE KEY-----\nKEY_CANARY'].join(' '),
    'docs/guide.json': 'JSON_CANARY',
    'src/notes.md': 'CODE_CANARY',
  });
  run(
    'INSERT INTO repositories VALUES(?,?,?,?)',
    'saved',
    'https://github.com/example/saved.git',
    'main',
    rev,
  );
  fs.writeFileSync(path.join(repo, 'README.md'), 'NEW_CANARY');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'newer');
  assert.equal(await ask('saved', '请润色附件'), '');
  assert.equal(await ask('saved', '请不要参考仓库，只看附件'), '');
  for (const q of [
    '解释什么是 GitHub 仓库',
    '对比 GitHub 和 GitLab 仓库',
    'What is a Git repository?',
    '要怎样连接这个仓库？',
    '如何使用 GitHub 仓库？',
    'How do I use Git repositories?',
  ])
    assert.equal(await ask('saved', q), '');
  const out = await ask('saved');
  assert.match(out, /Committed overview/);
  assert.match(out, /温度梯度实验记录/);
  assert.ok(out.includes(rev.slice(0, 12)));
  assert.doesNotMatch(out, /CANARY/);
  assert.ok(out.length < 13000);
});
test('no fallback to arbitrary workspace repos or another discussion', async () => {
  room('empty');
  await assert.rejects(() => ask('empty'), /本讨论尚未连接仓库.*主持人.*附件/);
  init(path.join(room('unregistered'), 'repo'), { 'README.md': 'unregistered' });
  await assert.rejects(() => ask('unregistered'), /主持人.*GitHub.*附件/);
  await assert.rejects(() => ask('../saved'), /主持人.*GitHub.*附件/);
});
test('reports a registered but unreadable snapshot separately from no eligible docs', async () => {
  const repo = path.join(room('nodocs'), 'repo'),
    rev = init(repo, { 'src/code.md': 'source only' });
  run(
    'INSERT INTO repositories VALUES(?,?,?,?)',
    'nodocs',
    'https://github.com/example/docs.git',
    'main',
    rev,
  );
  await assert.rejects(
    () => ask('nodocs', 'Summarize the linked repository'),
    /未找到.*文档.*附件/,
  );
  room('missing');
  run(
    'INSERT INTO repositories VALUES(?,?,?,?)',
    'missing',
    'https://github.com/example/docs.git',
    'main',
    rev,
  );
  await assert.rejects(
    () => ask('missing', '请查看本项目仓库'),
    /^Error: 无法读取.*附件/,
  );
});
test('rejects symlink entries, binary blobs, untracked files, and oversized blobs', async () => {
  const repo = path.join(room('excluded'), 'repo');
  init(repo, {
    'docs/target.md': 'SYMLINK_CANARY',
    'docs/binary.txt': Buffer.from([0, 255, 254]),
    'docs/large.txt': 'x'.repeat(129 * 1024),
  });
  const blob = git(repo, 'rev-parse', 'HEAD:docs/target.md');
  git(repo, 'update-index', '--cacheinfo', '120000,' + blob + ',docs/target.md');
  git(repo, 'commit', '-qm', 'linked entry');
  fs.writeFileSync(path.join(repo, 'README.md'), 'UNTRACKED_CANARY');
  run(
    'INSERT INTO repositories VALUES(?,?,?,?)',
    'excluded',
    'https://github.com/example/docs.git',
    'main',
    git(repo, 'rev-parse', 'HEAD'),
  );
  await assert.rejects(() => ask('excluded'), /未找到.*附件/);
});
test('owner-created linked worktree requires matching Git registration and branch', async () => {
  const parent = room('linked'),
    src = path.join(dir, 'source');
  init(src, { 'README.md': 'linked room documentation' });
  execFileSync(
    process.execPath,
    [fileURLToPath(new URL('../link-project.mjs', import.meta.url)), 'linked', src],
    { windowsHide: true },
  );
  assert.match(await ask('linked'), /linked room documentation/);
  const forged = path.join(room('forged'), 'repo');
  fs.mkdirSync(forged);
  fs.copyFileSync(path.join(parent, 'repo', '.git'), path.join(forged, '.git'));
  await assert.rejects(() => ask('forged'), /主持人.*GitHub.*附件/);
});
