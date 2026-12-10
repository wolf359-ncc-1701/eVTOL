import fs from 'node:fs';
import path from 'node:path';
import { builtinAgents } from '../runtime/agent-runtime.mjs';
import { data, one, rows } from './store.mjs';

const configuration = path.join(data, 'disabled-agents.json');
const events = path.join(data, 'agent-availability-events.json');

export function configuredDisabledAgents() {
  try {
    const names = JSON.parse(fs.readFileSync(configuration, 'utf8'));
    if (!Array.isArray(names) || names.length > 256) throw Error('Invalid list');
    return new Set(
      names
        .filter((name) => typeof name === 'string' && /^[-\p{L}\p{N}]{1,48}$/u.test(name))
        .map((name) => name.toLowerCase()),
    );
  } catch (error) {
    if (error.code !== 'ENOENT') throw Error('智能体停用配置无效。');
    return new Set();
  }
}

function registeredAgent(name) {
  return (
    builtinAgents.includes(name) ||
    Boolean(one("SELECT name FROM persons WHERE name=? AND role='worker'", name))
  );
}

export function availableAgent(name) {
  const normalized = typeof name === 'string' ? name.toLowerCase() : '';
  return (
    normalized === name &&
    !configuredDisabledAgents().has(normalized) &&
    registeredAgent(normalized)
  );
}

export function enabledAgentNames(names) {
  return names.filter((name) => availableAgent(name));
}

export function agentAvailabilityEvents() {
  try {
    const list = JSON.parse(fs.readFileSync(events, 'utf8'));
    if (!Array.isArray(list) || list.length > 200) throw Error('Invalid list');
    return list.filter((entry) => entry && typeof entry === 'object').slice(-100);
  } catch (error) {
    if (error.code !== 'ENOENT') throw Error('智能体操作记录无效。');
    return [];
  }
}

export function agentStatuses() {
  const disabled = configuredDisabledAgents();
  const workers = rows("SELECT name FROM persons WHERE role='worker' ORDER BY rowid");
  return [...builtinAgents, ...workers.map((worker) => worker.name)].map((name) => ({
    name,
    disabled: disabled.has(name.toLowerCase()),
    builtin: builtinAgents.includes(name),
  }));
}

export function setAgentAvailability({ agent, enabled, reason, operator }) {
  const normalized = typeof agent === 'string' ? agent.toLowerCase() : '';
  if (normalized !== agent || !registeredAgent(normalized))
    throw Object.assign(Error('找不到这个智能体。'), { status: 404 });
  if (normalized === 'codex')
    throw Object.assign(Error('Codex 是基础执行器，不能停用。'), { status: 403 });
  if (typeof enabled !== 'boolean')
    throw Object.assign(Error('启用状态无效。'), { status: 400 });
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 200)
    throw Object.assign(Error('请填写 1 到 200 字的操作原因。'), { status: 400 });

  const disabled = configuredDisabledAgents();
  if (enabled) disabled.delete(normalized);
  else disabled.add(normalized);
  const names = [...disabled].sort();
  fs.writeFileSync(configuration, JSON.stringify(names) + '\n');

  const history = agentAvailabilityEvents();
  history.push({
    time: new Date().toISOString(),
    operator,
    agent: normalized,
    action: enabled ? 'enable' : 'disable',
    reason: reason.trim(),
  });
  fs.writeFileSync(events, JSON.stringify(history.slice(-100), null, 2) + '\n');
  return agentStatuses();
}

