import fs from 'node:fs';
import path from 'node:path';
import { builtinAgents } from '../runtime/agent-runtime.mjs';
import { data, one } from './store.mjs';

const configuration = path.join(data, 'disabled-agents.json');
const disabled = configuredDisabledAgents();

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

export function availableAgent(name) {
  const normalized = typeof name === 'string' ? name.toLowerCase() : '';
  return (
    normalized === name &&
    !disabled.has(normalized) &&
    (builtinAgents.includes(name) ||
      Boolean(one("SELECT name FROM persons WHERE name=? AND role='worker'", name)))
  );
}

export function enabledAgentNames(names) {
  return names.filter((name) => availableAgent(name));
}

