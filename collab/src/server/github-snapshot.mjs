import { createHash } from 'node:crypto';
import { safeText } from './repo-doc-context.mjs';

const hash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
// Latest is opt-in. A request for the newest attachment is unrelated to Git.
export function latestRepo(q) {
  const repo =
    '(?:仓库|倉庫|代码库|代碼庫|远端|遠端|远程分支|GitHub|\\brepo(?:sitory)?\\b|\\bremote\\b)';
  const fresh =
    '(?:最新|同步|刷新|拉取|实时|實時|\\blatest\\b|\\brefresh\\b|\\bsync\\b|\\bfetch\\b|up.to.date)';
  if (
    /(?:不要|不必|无需|不用|不需要|别|do not|don't|without|skip)\s*(?:从远端)?\s*(?:同步|刷新|拉取|联网|更新|核验|sync|refresh|fetch)/iu.test(
      q,
    )
  )
    return false;
  return new RegExp(
    fresh +
      '[^。！？；，,\\n]{0,24}' +
      repo +
      '|' +
      repo +
      '[^。！？；，,\\n]{0,24}' +
      fresh,
    'iu',
  ).test(q);
}
// Access token, if provided by the host, should be fine-grained with Contents: read
// for the intended repos. No remote URL or token comes from the agent or prompt.
export async function githubSnapshot(binding, local, { signal } = {}) {
  const m =
    /^https:\/\/github\.com\/([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9_.-]{1,100})\.git$/i.exec(
      binding.url,
    );
  const branch = binding.branch;
  if (
    !m ||
    /^\.+$/.test(m[2]) ||
    typeof branch !== 'string' ||
    !branch ||
    branch.length > 240 ||
    /[\u0000-\u001f\u007f]/u.test(branch)
  )
    throw Error();
  const base = 'https://api.github.com/repos/' + m[1] + '/' + m[2],
    checkedAt = new Date().toISOString();
  const headers = { 'User-Agent': 'Project-Room', Accept: 'application/vnd.github+json' };
  const token = process.env.COLLAB_GITHUB_READ_TOKEN;
  if (token) headers.Authorization = 'Bearer ' + token;
  let requests = 0;
  async function get(route, limit, raw = false) {
    if (++requests > 36) throw Error('已达到本任务 GitHub 读取次数限制。');
    const timeout = AbortSignal.timeout(12000),
      combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const res = await fetch(base + route, {
      method: 'GET',
      headers: raw ? { ...headers, Accept: 'application/vnd.github.raw+json' } : headers,
      signal: combined,
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
    });
    if (!res.ok || Number(res.headers.get('content-length')) > limit || !res.body) {
      await res.body?.cancel();
      throw Error();
    }
    const reader = res.body.getReader(),
      chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > limit) throw Error();
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const bytes = Buffer.concat(chunks, total);
    return raw ? bytes : JSON.parse(bytes.toString('utf8'));
  }
  const [head] = await get(
    '/commits?' + new URLSearchParams({ sha: branch, per_page: '1' }),
    128 * 1024,
  );
  const sha = head?.sha,
    tree = head?.commit?.tree?.sha;
  if (!hash.test(sha) || !hash.test(tree) || sha.length !== tree.length) throw Error();
  if (sha === local?.sha) return { ...local, checkedAt };
  const index = await get('/git/trees/' + tree + '?recursive=1', 8 * 1024 * 1024);
  if (index.sha !== tree || index.truncated !== false || !Array.isArray(index.tree))
    throw Error();
  const all = index.tree
    .filter(
      (e) =>
        e &&
        typeof e.path === 'string' &&
        e.path.length <= 320 &&
        e.type === 'blob' &&
        ['100644', '100755'].includes(e.mode) &&
        hash.test(e.sha) &&
        e.sha.length === sha.length &&
        Number.isSafeInteger(e.size) &&
        e.size > 0 &&
        e.size <= 256 * 1024,
    )
    .map((e) => ({ id: e.sha, name: e.path, mode: e.mode, size: e.size }));
  const known = new Map(all.map((e) => [e.id, e.size])),
    localObjects = new Map(local?.all.map((e) => [e.id, e]) || []);
  const remoteErrors = { count: 0 };
  async function read(e) {
    if (!known.has(e.id) || known.get(e.id) !== e.size) throw Error();
    const old = localObjects.get(e.id);
    if (old && old.size === e.size)
      try {
        return await local.read(old);
      } catch {
        signal?.throwIfAborted();
      }
    try {
      const bytes = await get('/git/blobs/' + e.id, e.size, true);
      if (
        bytes.length !== e.size ||
        createHash(sha.length === 64 ? 'sha256' : 'sha1')
          .update('blob ' + bytes.length + '\0')
          .update(bytes)
          .digest('hex') !== e.id
      )
        throw Error();
      return safeText(bytes);
    } catch {
      signal?.throwIfAborted();
      remoteErrors.count++;
      throw Error('未能读取或校验远端文件。');
    }
  }
  return { sha, all, read, checkedAt, remoteErrors };
}
