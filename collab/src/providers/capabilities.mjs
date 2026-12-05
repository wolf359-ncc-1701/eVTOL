import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  defaultModelFor,
  routerAgentForModel,
  routerAgents,
  routerModelsFor,
} from '../runtime/agent-runtime.mjs';
const execute = promisify(execFile);
const home = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const levels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const validModel = (s) => typeof s === 'string' && /^[\w][\w./:@+-]{0,127}$/.test(s);
const validPlugin = (s) => typeof s === 'string' && /^[\w-]+@[\w-]+$/.test(s);
const read = async (f, otherwise = '') =>
  fs
    .readFile(f, 'utf8')
    .then((s) => s.replace(/^\uFEFF/, ''))
    .catch(() => otherwise);
const json = async (f) => {
  try {
    return JSON.parse(await read(f));
  } catch {
    return {};
  }
};
const empty = () => ({
  models: [],
  plugins: [],
  modes: ['execute', 'plan'],
  canAuto: false,
  outputLimit: false,
});
export const validOutputLimit = (v) => Number.isSafeInteger(v) && v >= 1024 && v <= 32768;
export function childEnv() {
  const env = {};
  const allowed =
    /^(?:PATH|PATHEXT|SystemRoot|WINDIR|ComSpec|SystemDrive|TEMP|TMP|TMPDIR|HOME|USERPROFILE|USERNAME|USERDOMAIN|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|ProgramData|ProgramFiles(?:\(x86\))?|ProgramW6432|LANG|LC_ALL|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|SSL_CERT_FILE|CODEX_HOME|CODEX_PERMISSION_PROFILE|CODEX_SANDBOX_NETWORK_DISABLED)$/i;
  for (const [key, value] of Object.entries(process.env))
    if (allowed.test(key)) env[key] = value;
  return env;
}
const memory = new Map();
async function cached(key, fn) {
  const current = memory.get(key);
  if (current && current.until > Date.now()) return current.promise;
  const promise = fn().catch((e) => {
    memory.delete(key);
    throw e;
  });
  memory.set(key, { until: Date.now() + 60000, promise });
  return promise;
}
export async function trustedCLI(cwd) {
  const win = process.platform === 'win32',
    name = win ? 'codex.exe' : 'codex';
  for (const raw of (process.env.PATH || '').split(path.delimiter)) {
    const dir = raw.replace(/^"|"$/g, '');
    if (!path.isAbsolute(dir)) continue;
    try {
      const file = await fs.realpath(path.join(dir, name)),
        rel = path.relative(cwd, file);
      if (!(rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)))
        continue;
      await fs.access(file, win ? 0 : 1);
      if ((await fs.stat(file)).isFile()) return file;
    } catch {}
  }
  throw Error('找不到工作区外安装的 Codex CLI。');
}
// The CLI config opt-in and the corresponding installed plugin manifest must both exist.
// The installation cache alone may also contain removed or currently disabled plugins.
async function codexCaps() {
  const dir = home(),
    caps = empty(),
    config = await read(path.join(dir, 'config.toml'));
  const cli = await trustedCLI(process.cwd()).catch(() => null);
  if (!cli) return caps;
  // The room isolates Codex from plugins, host integrations and permission escalation.
  caps.canAuto = false;
  const configured = config.match(/^model\s*=\s*"([^"]+)"/m)?.[1];
  const file = config.match(/^model_catalog_json\s*=\s*["']([^"']+)["']/m)?.[1];
  let catalog = await json(
    file && path.isAbsolute(file) ? file : path.join(dir, 'models_cache.json'),
  );
  if (!Array.isArray(catalog.models) || !catalog.models.length) {
    try {
      const response = await execute(cli, ['debug', 'models'], {
        cwd: os.tmpdir(),
        env: childEnv(),
        windowsHide: true,
        timeout: 5000,
        maxBuffer: 16 * 1024 * 1024,
      });
      const data = JSON.parse(response.stdout);
      catalog = Array.isArray(data) ? { models: data } : data;
    } catch {
      catalog = {};
    }
  }
  for (const m of catalog.models || [])
    if (
      validModel(m.slug) &&
      m.visibility !== 'hide' &&
      m.visibility !== 'hidden' &&
      m.supported_in_api !== false
    ) {
      caps.models.push({
        id: m.slug,
        label: String(m.display_name || m.slug).slice(0, 100),
        efforts: (m.supported_reasoning_levels || [])
          .map((x) => x.effort)
          .filter((x) => levels.includes(x)),
        ...(Number.isSafeInteger(m.context_window) && m.context_window > 0
          ? { contextWindow: m.context_window }
          : {}),
      });
    }
  if (
    configured &&
    validModel(configured) &&
    !caps.models.some((m) => m.id === configured)
  )
    caps.models.unshift({ id: configured, label: configured, efforts: [] });
  caps.models.sort((a, b) => Number(b.id === configured) - Number(a.id === configured));

  return caps;
}

export async function modelCatalog(base, key) {
  const endpoint = base.replace(/\/+$/, '').replace(/\/v1$/, '') + '/v1/models';
  const r = await fetch(endpoint, {
    redirect: 'error',
    headers: key ? { Authorization: 'Bearer ' + key } : {},
    signal: AbortSignal.timeout(3500),
  });
  if (!r.ok) {
    await r.body?.cancel();
    throw Error('模型目录 HTTP ' + r.status);
  }
  let n = 0;
  const chunks = [];
  for await (const c of r.body) {
    if ((n += c.length) > 1024 * 1024) throw Error('模型目录过大');
    chunks.push(c);
  }
  return (JSON.parse(Buffer.concat(chunks).toString('utf8')).data || [])
    .filter((x) => validModel(x?.id))
    .slice(0, 4096);
}
export function catalogModel(id, rows) {
  const m = rows.find((x) => x.id === id),
    size = m?.context_window || m?.context_length || m?.max_context_length;
  return {
    id,
    label: String(m?.name || m?.display_name || id).slice(0, 100),
    efforts: levels.filter((e) => rows.some((x) => x.id === id + '-' + e)),
    ...(Number.isSafeInteger(size) && size > 0 ? { contextWindow: size } : {}),
  };
}
let localRows = [];
async function localModels() {
  const cfg = await json(
    path.join(
      os.homedir(),
      '.agents',
      'skills',
      'local-router-model',
      'config.local.json',
    ),
  );
  localRows = await modelCatalog(
    process.env.LOCAL_ROUTER_BASE_URL || cfg.base_url || 'http://127.0.0.1:8045',
    process.env.LOCAL_ROUTER_API_KEY || cfg.api_key,
  ).catch(() => []);
  return localRows;
}
export async function getCapabilities(agent) {
  if (agent === 'codex') return cached('codex', codexCaps);
  if (!routerAgents.includes(agent)) return empty();
  const rows = await cached('router', localModels);
  const base = defaultModelFor(agent);
  const models = rows.some((row) => row.id === base)
    ? routerModelsFor(agent)
        .filter((id) => rows.some((row) => row.id === id))
        .map((id) => {
          const model = catalogModel(id, rows);
          return {
            ...model,
            efforts: model.efforts.filter((effort) =>
              routerAgentForModel(id + '-' + effort),
            ),
          };
        })
    : [];
  return { ...empty(), models, outputLimit: true };
}
export function routerModel(model, effort) {
  const id = defaultModelFor(model) ?? model;
  if (!validModel(id)) throw Error('模型名称无效。');
  const owner = routerAgentForModel(id);
  if (!owner || !localRows.some((row) => row.id === id))
    throw Error('路由未公布该模型。');
  if (!effort || effort === 'default') return id;
  const target = id + '-' + effort;
  if (
    id !== defaultModelFor(owner) ||
    routerAgentForModel(target) !== owner ||
    !localRows.some((row) => row.id === target)
  )
    throw Error('路由未公布该思考级别。');
  return target;
}
export function validateOptions(options = {}, caps) {
  const mode = options.mode || 'execute',
    auto = options.auto === true || options.approval === 'auto';
  if (!caps.modes.includes(mode) || (auto && (!caps.canAuto || mode === 'plan')))
    throw Error('执行器不支持该模式或自动审批。');
  const model = options.model && options.model !== 'default' ? options.model : undefined;
  const selected = model ? caps.models.find((m) => m.id === model) : caps.models[0];
  const effort =
    options.effort && options.effort !== 'default' ? options.effort : undefined;
  if ((model && !selected) || (effort && !selected?.efforts.includes(effort)))
    throw Error('执行器不支持所选模型或思考级别。');
  const plugins = options.plugins || [];
  if (
    !Array.isArray(plugins) ||
    plugins.length > 32 ||
    plugins.some((id) => !validPlugin(id) || !caps.plugins.some((x) => x.id === id)) ||
    (mode === 'plan' && plugins.length)
  )
    throw Error('所选插件不存在或计划模式不允许调用插件。');
  const { maxOutputTokens } = options;
  if (
    maxOutputTokens !== undefined &&
    (!caps.outputLimit || !validOutputLimit(maxOutputTokens))
  )
    throw Error('执行器不支持所选输出额度。');
  return {
    mode,
    auto,
    model,
    effort,
    plugins: [...new Set(plugins)],
    contextWindow: selected?.contextWindow,
    maxOutputTokens,
  };
}
