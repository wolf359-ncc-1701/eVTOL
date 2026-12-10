import { openVspExecutable, openVspPlugin } from './openvsp.mjs';
import { routerAgents } from '../runtime/agent-runtime.mjs';
import { configuredDisabledAgents } from './agent-availability.mjs';
import { one, run } from './store.mjs';
import { getCapabilities, validOutputLimit } from '../providers/capabilities.mjs';

const plain = {
  models: [],
  plugins: [],
  modes: ['execute'],
  canAuto: false,
  outputLimit: false,
};
const text = (v, n = 140) => (typeof v === 'string' ? v.slice(0, n) : '');
const natural = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const error = (msg) => Object.assign(Error(msg), { status: 400 });
function list(v) {
  return Array.isArray(v) ? v : [];
}
export function cleanCaps(raw) {
  return {
    ...(['codex', 'provider'].includes(raw?.adapter) ? { adapter: raw.adapter } : {}),
    models: list(raw?.models)
      .slice(0, 256)
      .filter((m) => typeof m?.id === 'string' && m.id.length <= 140)
      .map((m) => ({
        id: m.id,
        label: text(m.label) || m.id,
        efforts: list(m.efforts)
          .filter((e) => typeof e === 'string' && e.length <= 24)
          .slice(0, 12),
        ...(natural(m.contextWindow) && m.contextWindow > 0
          ? { contextWindow: m.contextWindow }
          : {}),
      })),
    plugins: list(raw?.plugins)
      .slice(0, 128)
      .filter((p) => typeof p?.id === 'string' && p.id.length <= 180)
      .map((p) => ({ id: p.id, label: text(p.label) || p.id })),
    modes: list(raw?.modes).includes('plan') ? ['execute', 'plan'] : ['execute'],
    canAuto: raw?.canAuto === true,
    outputLimit: raw?.adapter !== 'codex' && raw?.outputLimit === true,
  };
}
export function updateWorkerCaps(name, raw) {
  const json = JSON.stringify(cleanCaps(raw));
  run(
    'INSERT INTO worker_capabilities VALUES(?,?) ON CONFLICT(name) DO UPDATE SET capabilities=excluded.capabilities WHERE capabilities!=excluded.capabilities',
    name,
    json,
  );
}
export async function available(agent, owner) {
  if (configuredDisabledAgents().has(agent)) return plain;
  let caps = plain;
  if (agent === 'codex' || routerAgents.includes(agent))
    caps = cleanCaps(await getCapabilities(agent));
  else {
    const c = one('SELECT capabilities FROM worker_capabilities WHERE name=?', agent);
    if (c) caps = JSON.parse(c.capabilities);
  }
  const hosted = routerAgents.includes(agent)
    ? process.env.COLLAB_LEGACY_TOOLS !== '1'
    : agent === 'codex' && process.env.COLLAB_NATIVE_CODEX !== '1';
  const plugins = owner
    ? caps.plugins.filter((plugin) => plugin.id !== openVspPlugin.id)
    : [];
  return {
    ...caps,
    outputLimit: caps.adapter !== 'codex' && caps.outputLimit === true,
    canAuto: owner && caps.canAuto,
    plugins: hosted && openVspExecutable() ? [...plugins, openVspPlugin] : plugins,
  };
}
export async function selectOptions(agent, v, owner) {
  if (v == null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw error('任务设置格式无效');
  const model = v.model || '',
    effort = v.effort || '',
    mode = v.mode || 'execute',
    approval = v.approval || 'default',
    plugins = v.plugins ?? [];
  const { maxOutputTokens } = v;
  if (maxOutputTokens !== undefined && !validOutputLimit(maxOutputTokens))
    throw error('输出额度必须是 1024 到 32768 之间的整数');
  if (!Array.isArray(plugins) || plugins.length > 8) throw error('单次最多选择 8 个插件');
  if (
    !model &&
    !effort &&
    mode === 'execute' &&
    approval === 'default' &&
    !plugins.length &&
    maxOutputTokens === undefined
  )
    return {};
  const c = await available(agent, owner);
  if (maxOutputTokens !== undefined && !c.outputLimit)
    throw error('该执行器不支持手动设置输出额度');
  const m = c.models.find((x) => x.id === model);
  if (model && !m) throw error('所选模型已不可用，请刷新选择');
  if (effort && !m?.efforts.includes(effort))
    throw error('请为选中的模型选择支持的思考程度');
  if (!c.modes.includes(mode)) throw error('该执行器不支持此模式');
  if (
    !['auto', 'default'].includes(approval) ||
    (approval === 'auto' && (!c.canAuto || mode === 'plan'))
  )
    throw error('当前用户或模式不能使用自动审批');
  if (
    plugins.length &&
    (mode === 'plan' || plugins.some((id) => !c.plugins.some((p) => p.id === id)))
  )
    throw error('所选插件不可用');
  return {
    model,
    effort,
    mode,
    approval,
    auto: approval === 'auto',
    plugins: [...new Set(plugins)],
    ...(m?.contextWindow ? { contextWindow: m.contextWindow } : {}),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
  };
}
export const storedOptions = (id) =>
  JSON.parse(one('SELECT options FROM task_settings WHERE task=?', id)?.options || '{}');
export function saveUsage(t, raw) {
  if (!raw || typeof raw !== 'object') return;
  const opts = storedOptions(t.id);
  const usage = {
    agent: t.agent,
    model: text(raw.model) || opts.model || t.agent,
    requestedModel: opts.model || null,
  };
  for (const key of [
    'inputTokens',
    'outputTokens',
    'cachedTokens',
    'contextTokens',
    'contextWindow',
    'estimatedContextTokens',
  ])
    if (natural(raw[key])) usage[key] = raw[key];
  if (!usage.contextWindow && opts.contextWindow)
    usage.contextWindow = opts.contextWindow;
  run(
    "INSERT INTO task_settings VALUES(?,'{}',?) ON CONFLICT(task) DO UPDATE SET usage=excluded.usage",
    t.id,
    JSON.stringify(usage),
  );
}
export function lastUsage(thread, agent) {
  const row = one(
    'SELECT s.usage FROM task_settings s JOIN tasks t ON t.id=s.task WHERE t.thread=? AND t.agent=? AND s.usage IS NOT NULL ORDER BY t.rowid DESC LIMIT 1',
    thread,
    agent,
  );
  return row ? JSON.parse(row.usage) : null;
}
