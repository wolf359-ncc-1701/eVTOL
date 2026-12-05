import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

test('release staging leaves the parent project intact and rejects private inputs', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'room-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const src = path.join(root, 'src'),
    repo = path.join(root, 'repo');
  for (const dir of [src, repo]) mkdirSync(dir);
  const git = (...args) => {
    const r = spawnSync(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        '-C',
        repo,
        ...args,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-b', 'main');
  git('remote', 'add', 'origin', 'https://github.com/wolf359-ncc-1701/eVTOL.git');
  writeFileSync(path.join(repo, 'README.md'), 'existing project');
  git('add', 'README.md');
  git('commit', '-m', 'fixture');
  copyFileSync(
    new URL('../release-stage.mjs', import.meta.url),
    path.join(src, 'release-stage.mjs'),
  );
  const manifest = path.join(src, 'release-files.json'),
    names = ['release.json', 'release-files.json', 'app.mjs'];
  writeFileSync(
    path.join(src, 'release.json'),
    JSON.stringify({ version: '2026.12.05.4' }),
  );
  const app = path.join(src, 'app.mjs');
  const stage = () =>
    spawnSync(process.execPath, [path.join(src, 'release-stage.mjs'), repo], {
      encoding: 'utf8',
      windowsHide: true,
    });
  writeFileSync(manifest, JSON.stringify([...names, 'data/secrets.json']));
  writeFileSync(app, '// fixture');
  assert.match(stage().stderr, /Forbidden source entry/);
  assert.equal(git('diff', '--cached', '--name-only'), '');
  writeFileSync(manifest, JSON.stringify(names));
  writeFileSync(app, 'sk-' + 'x'.repeat(32));
  assert.match(stage().stderr, /Potential credential/);
  writeFileSync(app, '// reviewed source');
  const result = stage();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    git('diff', '--cached', '--name-only').split(/\r?\n/).sort(),
    names.map((x) => 'collab/' + x).sort(),
  );
  assert.equal(readFileSync(path.join(repo, 'README.md'), 'utf8'), 'existing project');
  assert.match(stage().stderr, /must be clean/);
});
