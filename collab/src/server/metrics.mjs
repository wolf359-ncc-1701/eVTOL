import {
  defaultModelFor,
  routerAgents,
  routerAgentForModel,
} from '../runtime/agent-runtime.mjs';
import { spawn } from 'node:child_process';
import { realpath, access } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const origin = 'http://127.0.0.1:8046',
  maxBytes = 4 * 1024 * 1024;
const count = (x) => (Number.isSafeInteger(x) && x >= 0 ? x : null);
const pct = (x) => (Number.isFinite(x) && x >= 0 && x <= 100 ? x : null);
const safeAgent = (x) =>
  typeof x === 'string' && /^[\p{L}\p{N}_-]{1,48}$/u.test(x) ? x : null;
const safeModel = (x) =>
  typeof x === 'string' &&
  (routerAgentForModel(x) ||
    /^(?:gemini-|gpt-|o[1-9]|codex|project-codex)[a-z0-9._-]{0,70}$/i.test(x))
    ? x
    : null;
function iso(x) {
  if (typeof x === 'string' && !/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(x)) return null;
  if (typeof x !== 'string' && (!Number.isFinite(x) || x <= 0)) return null;
  const d = new Date(typeof x === 'number' && x < 1e11 ? x * 1000 : x);
  return Number.isFinite(d.valueOf()) ? d.toISOString() : null;
}
async function getJson(resource) {
  const r = await fetch(origin + resource, {
    signal: AbortSignal.timeout(3500),
    redirect: 'error',
    headers: { Accept: 'application/json' },
  });
  if (!r.ok || Number(r.headers.get('content-length')) > maxBytes) {
    await r.body?.cancel();
    throw Error('unavailable');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of r.body) {
    size += chunk.length;
    if (size > maxBytes) throw Error('unavailable');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function codexBinary() {
  // Only installation locations are considered. Never resolve a binary from the project or current directory.
  const win = process.platform === 'win32';
  const roots = win
    ? [path.join(process.env.LOCALAPPDATA || os.homedir(), 'OpenAI', 'Codex', 'bin')]
    : ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin'];
  const executable = win ? 'codex.exe' : 'codex';
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    try {
      const f = await realpath(path.join(dir, executable));
      if (
        !roots.some((root) => {
          const rel = path.relative(root, f);
          return (
            rel &&
            !rel.startsWith('..' + path.sep) &&
            rel !== '..' &&
            !path.isAbsolute(rel)
          );
        })
      )
        continue;
      await access(f);
      return f;
    } catch {}
  }
  throw Error('Codex unavailable');
}
async function codexRPC() {
  const cli = await codexBinary();
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) =>
      /^(?:PATH|PATHEXT|SystemRoot|WINDIR|SystemDrive|COMSPEC|TEMP|TMP|TMPDIR|HOME|USERPROFILE|USERNAME|USERDOMAIN|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|ProgramData|ProgramFiles(?:\(x86\))?|ProgramW6432|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|SSL_CERT_FILE|CODEX_HOME|LANG|LC_ALL)$/i.test(
        k,
      ),
    ),
  );
  return new Promise((resolve, reject) => {
    const child = spawn(cli, ['--no-daemon', 'app-server', '--listen', 'stdio://'], {
      shell: false,
      windowsHide: true,
      cwd: os.tmpdir(),
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let done = false,
      pending = '',
      stage = 1,
      bytes = 0;
    const stop = (data) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdin.destroy();
      child.stdout.destroy();
      child.kill();
      if (data) resolve(data);
      else reject(Error('Codex limits unavailable'));
    };
    const timer = setTimeout(() => stop(), 12000);
    const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
    child.once('error', () => stop());
    child.once('close', () => stop());
    child.stdin.on('error', () => stop());
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (done) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > maxBytes) return stop();
      pending += chunk;
      let i;
      while (!done && (i = pending.indexOf('\n')) >= 0) {
        const s = pending.slice(0, i);
        pending = pending.slice(i + 1);
        let msg;
        try {
          msg = JSON.parse(s);
        } catch {
          continue;
        }
        if (msg?.id !== stage) continue;
        if (msg.error || !msg.result) return stop();
        if (stage === 1) {
          stage = 2;
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/rateLimits/read', params: null });
        } else stop(msg.result);
      }
    });
    send({
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: 'room_metrics', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      },
    });
  });
}
const blankCodex = (status) => ({ status, asOf: null, windows: [] });
const blankAgy = (status) => ({
  status,
  asOf: null,
  quotaAsOf: null,
  window: '7d',
  requests: null,
  totalTokens: null,
  windows: [],
});
function codexView(raw, now) {
  const limit = raw?.rateLimits ?? raw?.rateLimitsByLimitId?.codex;
  const windows = [];
  for (const [key, label] of [
    ['primary', '主要窗口'],
    ['secondary', '次要窗口'],
  ]) {
    const w = limit?.[key],
      used = pct(w?.usedPercent);
    if (used == null) continue;
    windows.push({
      label,
      usedPercent: used,
      remainingPercent: Math.round((100 - used) * 10) / 10,
      windowMinutes: count(w.windowDurationMins),
      resetAt: iso(w.resetsAt),
    });
  }
  return windows.length
    ? { status: 'ok', asOf: new Date(now()).toISOString(), windows }
    : blankCodex('unavailable');
}
function modelCaps(payload) {
  const out = {};
  for (const m of Array.isArray(payload?.models) ? payload.models : []) {
    const id = safeModel(m.id),
      n = count(m.context_length);
    if (id && n) out[id] = n;
  }
  return out;
}
const groupNames = new Map([
  ['Gemini Models', 'Gemini'],
  ['Claude and GPT models', 'Claude / GPT'],
]);
const windowNames = new Map([
  ['5h', '5 小时'],
  ['weekly', '每周'],
  ['daily', '每日'],
  ['monthly', '每月'],
]);
function agyView(raw) {
  if (!raw?.usage && !raw?.quota) throw Error('unavailable');
  const groups = new Map();
  for (const account of raw.quota?.accounts || []) {
    if (account.is_forbidden === true) continue;
    for (const group of account.quota_groups || []) {
      const family = groupNames.get(group.display_name);
      if (!family) continue;
      for (const b of group.buckets || []) {
        const window = windowNames.get(b.window),
          n = pct(b.remaining_percent);
        if (!window || n == null) continue;
        const label = family + ' · ' + window;
        const a = groups.get(label) ?? {
          label,
          remainingMin: n,
          remainingMax: n,
          resetAt: iso(b.reset_time),
        };
        a.remainingMin = Math.min(a.remainingMin, n);
        a.remainingMax = Math.max(a.remainingMax, n);
        if (a.resetAt !== iso(b.reset_time)) a.resetAt = null;
        groups.set(label, a);
      }
    }
  }
  const summary = raw.usage?.window === '7d' ? raw.usage.summary : null;
  const requests = count(summary?.requests),
    totalTokens = count(summary?.total_tokens);
  if (!groups.size && requests === null && totalTokens === null)
    throw Error('unavailable');
  const windows = [...groups.values()].sort(
    (a, b) =>
      Number(b.label.startsWith('Gemini')) - Number(a.label.startsWith('Gemini')) ||
      a.label.localeCompare(b.label),
  );
  return {
    status: 'ok',
    asOf: iso(raw.generated_at),
    window: '7d',
    requests,
    totalTokens,
    windows,
    quotaAsOf: iso(raw.quota?.last_updated),
  };
}
function contextView(agent, usage, caps) {
  const a = safeAgent(agent) || safeAgent(usage?.agent);
  const u = usage && (!a || !usage.agent || a === usage.agent) ? usage : {};
  const model =
    safeModel(u.model) || (routerAgents.includes(a) ? defaultModelFor(a) : null);
  const base = model?.replace(/-(?:low|medium|high|xhigh)$/, '');
  const window = count(u.contextWindow) || caps[model] || caps[base] || null;
  const reported = count(u.contextTokens),
    estimated = count(u.estimatedContextTokens),
    tokens = reported ?? estimated;
  return {
    agent: a,
    model,
    source: reported !== null ? 'reported' : estimated !== null ? 'estimated' : 'unknown',
    tokens,
    window,
    percent:
      tokens !== null && window !== null
        ? Math.round((tokens / window) * 1000) / 10
        : null,
    inputTokens: count(u.inputTokens),
    outputTokens: count(u.outputTokens),
    cachedTokens: count(u.cachedTokens),
  };
}
export function createMetricsReader({
  codex = codexRPC,
  snapshot = () => getJson('/api/snapshot'),
  models = () => getJson('/api/models'),
  now = Date.now,
} = {}) {
  const cache = new Map();
  const cached = (id, fn, fallback, ttl = 60_000) => {
    const found = cache.get(id);
    if (found && (found.inFlight || found.until > now())) return found.promise;
    const entry = { inFlight: true, until: 0, promise: null };
    entry.promise = Promise.resolve()
      .then(fn)
      .then(
        (value) => {
          entry.until = now() + ttl;
          return value;
        },
        () => {
          entry.until = now() + 10_000;
          return fallback();
        },
      )
      .finally(() => {
        entry.inFlight = false;
      });
    cache.set(id, entry);
    return entry.promise;
  };
  return async ({ thread, agent, usage, owner } = {}) => {
    // Room authorization supplies usage for this thread. No cross-thread usage is cached here.
    if (agent && usage?.agent && agent !== usage.agent) usage = null;
    const privileged = owner === true;
    const wantCaps =
      !(count(usage?.contextWindow) > 0) &&
      !!(
        String(usage?.model || '').startsWith('gemini-') ||
        routerAgentForModel(usage?.model) ||
        routerAgents.includes(agent || usage?.agent)
      );
    const [c, ag, publicCaps] = await Promise.all([
      privileged
        ? cached(
            'codex',
            async () => codexView(await codex(), now),
            () => blankCodex('unavailable'),
          )
        : blankCodex('restricted'),
      privileged
        ? cached(
            'agy',
            async () => {
              const r = await snapshot();
              return { view: agyView(r), caps: modelCaps(r.models) };
            },
            () => ({ view: blankAgy('unavailable'), caps: {} }),
          )
        : { view: blankAgy('restricted'), caps: {} },
      !privileged && wantCaps
        ? cached(
            'models',
            async () => modelCaps(await models()),
            () => ({}),
            300000,
          )
        : {},
    ]);
    return {
      codex: c,
      agy: ag.view,
      context: contextView(agent, usage, { ...publicCaps, ...ag.caps }),
    };
  };
}
export const getMetrics = createMetricsReader();
