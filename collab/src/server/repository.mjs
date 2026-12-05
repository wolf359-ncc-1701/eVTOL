import path from 'node:path';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { data, one, run, workspace } from './store.mjs';

const exec = promisify(execFile);
const connecting = new Set();
async function gitExecutable() {
  for (const folder of (process.env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(folder)) continue;
    const exe = path.join(folder, process.platform === 'win32' ? 'git.exe' : 'git');
    if (
      await fs.stat(exe).then(
        (s) => s.isFile(),
        () => false,
      )
    )
      return exe;
  }
  throw problem(503, '宿主未找到 Git。');
}
async function systemProxy(git, url, dir) {
  if (
    process.platform !== 'win32' ||
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy
  )
    return [];
  // Respect an explicit (including explicitly empty) Git proxy before using Windows settings.
  try {
    await exec(git, ['config', '--get-urlmatch', 'http.proxy', url], {
      cwd: dir,
      windowsHide: true,
    });
    return [];
  } catch {}
  const ps = path.join(
    process.env.SystemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const script =
    "$target=[uri]'https://github.com'; $p=[Net.WebRequest]::GetSystemWebProxy().GetProxy($target); if($p -and $p.Host -ne $target.Host -and $p.Scheme -in 'http','https'){ $p.GetLeftPart([UriPartial]::Authority) }";
  try {
    const { stdout } = await exec(
      ps,
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { cwd: dir, windowsHide: true, timeout: 5000 },
    );
    if (!stdout.trim()) return [];
    const p = new URL(stdout.trim());
    return !p.username && !p.password && ['https:', 'http:'].includes(p.protocol)
      ? ['-c', 'http.proxy=' + p.origin]
      : [];
  } catch {
    return [];
  }
}
export const connectingRepo = (id) => connecting.has(id);
export const repository = (id) =>
  one('SELECT url,branch,revision AS "commit" FROM repositories WHERE thread=?', id) ||
  null;
function problem(status, msg) {
  return Object.assign(new Error(msg), { status });
}
export function githubURL(value) {
  const input = String(value ?? '').trim();
  const m = input.match(
    /^(?:https:\/\/github\.com\/)?([a-z\d](?:[a-z\d-]{0,38}))\/([\w.-]{1,100})\/?$/i,
  );
  const name = m?.[2].replace(/\.git$/i, '');
  if (!name || /^\.+$/.test(name))
    throw problem(400, '请输入 github.com 的 HTTPS 仓库地址，或 owner/repo。');
  return 'https://github.com/' + m[1] + '/' + name + '.git';
}
export async function connectRepository(thread, value) {
  const url = githubURL(value);
  if (connecting.has(thread)) throw problem(409, '这个讨论正在连接仓库。');
  const saved = repository(thread);
  if (saved?.url === url) return saved;
  if (saved) throw problem(409, '此讨论已连接仓库，请新建讨论连接另一个仓库。');
  if (
    one(
      "SELECT id FROM tasks WHERE thread=? AND status IN ('running','queued','approval')",
      thread,
    )
  )
    throw problem(409, '请等本讨论当前任务结束后连接仓库。');
  connecting.add(thread);
  const staging = path.join(data, 'clone-staging');
  let temp = null;
  try {
    const dir = workspace(thread),
      target = path.join(dir, 'repo');
    if (
      await fs.lstat(target).then(
        () => true,
        (e) => (e.code === 'ENOENT' ? false : Promise.reject(e)),
      )
    )
      throw problem(409, '讨论已有 repo 目录，已保留其中的文件。');
    if ((await fs.realpath(dir)) !== dir) throw problem(409, '项目目录已改变。');
    await fs.mkdir(staging, { recursive: true });
    temp = await fs.mkdtemp(path.join(staging, 'github-'));
    const exe = await gitExecutable(),
      proxy = await systemProxy(exe, url, temp);
    const git = (args, cwd) =>
      exec(
        exe,
        [
          ...proxy,
          '-c',
          'core.hooksPath=' + path.join(temp, 'no-hooks'),
          '-c',
          'credential.interactive=false',
          '-c',
          'protocol.allow=never',
          '-c',
          'protocol.https.allow=always',
          '-c',
          'http.lowSpeedLimit=1',
          '-c',
          'http.lowSpeedTime=20',
          ...args,
        ],
        {
          cwd,
          windowsHide: true,
          timeout: 120000,
          maxBuffer: 512 * 1024,
          env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: '0',
            GCM_INTERACTIVE: 'Never',
            GIT_LFS_SKIP_SMUDGE: '1',
          },
        },
      );
    const clone = path.join(temp, 'checkout');
    await git(
      ['clone', '--quiet', '--depth', '1', '--single-branch', '--', url, clone],
      temp,
    );
    const [branch, commit] = await Promise.all([
      git(['branch', '--show-current'], clone),
      git(['rev-parse', 'HEAD'], clone),
    ]);
    await fs.rename(clone, target);
    run(
      'INSERT INTO repositories VALUES(?,?,?,?)',
      thread,
      url,
      branch.stdout.trim(),
      commit.stdout.trim(),
    );
    return repository(thread);
  } catch (e) {
    if (e.status) throw e;
    if (/authentication|not found|credentials|403/i.test(e.stderr || ''))
      throw problem(422, '无法读取这个仓库。请检查仓库名及宿主 Git 的访问权限。');
    throw problem(502, 'GitHub 克隆未完成，请检查宿主网络、Git 凭据或磁盘空间。');
  } finally {
    connecting.delete(thread);
    if (
      temp &&
      path.dirname(temp) === staging &&
      (await fs.realpath(temp).catch(() => null)) === temp
    )
      await fs.rm(temp, { recursive: true, force: true }).catch(() => {});
  }
}
