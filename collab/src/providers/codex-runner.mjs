import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { realpath, stat, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  trustedCLI,
  getCapabilities,
  validateOptions,
  childEnv,
} from './capabilities.mjs';

const win = process.platform === 'win32';
import { safePath } from '../runtime/agent-runtime.mjs';
const maxLine = 1024 * 1024;
const maxPrompt = 64 * 1024;
const stage = {
  command_execution: '正在执行工作区命令',
  file_change: '正在修改工作区文件',
  collab_tool_call: '正在协调子任务',
  mcp_tool_call: '正在调用工具',
  web_search: '正在查询资料',
};

export function killTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null)
    return Promise.resolve();
  if (win) {
    const killer = spawn(
      path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
      ['/PID', String(child.pid), '/T', '/F'],
      { shell: false, windowsHide: true, stdio: 'ignore' },
    );
    const fallback = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    };
    return new Promise((resolve) => {
      killer.once('error', () => {
        fallback();
        resolve();
      });
      killer.once('close', (code) => {
        if (code) fallback();
        resolve();
      });
    });
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
    return Promise.resolve();
  }
}

// The CLI's item.completed/reasoning item is documented as a public summary.
// Other event types may contain raw model data or shell output and must never enter chat.
export function codexPublicItem(event) {
  if (event?.type !== 'item.completed' || typeof event.item?.text !== 'string')
    return null;
  const { type, text, phase, id } = event.item;
  if (type === 'reasoning') return { kind: 'summary', text: text.slice(0, 8000), id };
  if (type === 'agent_message' && (phase == null || phase === 'final_answer'))
    return { kind: 'answer', text };
  return null;
}
async function verifyNativeScope(cli, dir, settings, profile, signal) {
  const other = await mkdtemp(path.join(tmpdir(), 'room-native-probe-')),
    id = randomUUID(),
    outside = path.join(other, 'marker'),
    inside = path.join(dir, '.room-native-probe-' + id);
  let created = false;
  try {
    await writeFile(outside, id, { flag: 'wx' });
    await writeFile(inside, id, { flag: 'wx' });
    created = true;
    const command = win
      ? [
          path.join(
            process.env.SystemRoot,
            'System32',
            'WindowsPowerShell',
            'v1.0',
            'powershell.exe',
          ),
          '-NoProfile',
          '-Command',
          'if([IO.File]::ReadAllText(' +
            quotePS(inside) +
            ') -ne ' +
            quotePS(id) +
            '){exit 11};try{[void][IO.File]::ReadAllText(' +
            quotePS(outside) +
            ");exit 12}catch{};Write-Output 'ROOM_SCOPED'",
        ]
      : [
          '/bin/sh',
          '-c',
          '[ "$(cat "$1")" = "$3" ] && ! cat "$2" >/dev/null 2>&1 && printf ROOM_SCOPED',
          'room-probe',
          inside,
          outside,
          id,
        ];
    const probe = await promisify(execFile)(
      cli,
      ['sandbox', '--cd', dir, '-P', profile, ...settings, '--', ...command],
      {
        cwd: dir,
        env: childEnv(),
        windowsHide: true,
        signal,
        timeout: 15000,
        maxBuffer: 16384,
      },
    );
    if (probe.stdout.trim() !== 'ROOM_SCOPED') throw Error();
  } catch {
    throw Error('本平台无法核实原生 Codex 的讨论目录隔离，已阻止执行。');
  } finally {
    if (created) await rm(inside, { force: true });
    await rm(other, { recursive: true, force: true });
  }
}
const quotePS = (s) => "'" + s.replaceAll("'", "''") + "'";
// Publish only bounded metadata from the CLI. Raw command strings, their output,
// absolute paths and reasoning items never enter the timeline.
export function nativeItemEvents(event, { dir, runId = 'native' } = {}) {
  const item = event?.item,
    started = event?.type === 'item.started',
    ended = event?.type === 'item.completed';
  if (
    !item ||
    (!started && !ended) ||
    !Object.hasOwn(stage, item.type) ||
    typeof item.id !== 'string' ||
    !/^[-\w]{1,72}$/.test(item.id)
  )
    return [];
  const command = item.type === 'command_execution',
    change = item.type === 'file_change';
  const tool = command ? 'codex.command' : change ? 'codex.change' : 'codex.tool',
    callId = runId + ':' + item.id,
    meta = { tool, callId };
  if (started)
    return [{ ...meta, type: 'tool.start', label: stage[item.type], outcome: 'running' }];
  const outcome =
      item.status === 'failed' ||
      item.status === 'declined' ||
      item.error != null ||
      (Number.isInteger(item.exit_code) && item.exit_code !== 0)
        ? 'error'
        : item.status === 'completed' || item.status === 'success' || item.exit_code === 0
          ? 'ok'
          : 'unknown',
    events = [];
  if (command)
    events.push({
      ...meta,
      type: 'command',
      label:
        outcome === 'error'
          ? '工作区命令失败'
          : outcome === 'ok'
            ? '已执行工作区命令'
            : '工作区命令已结束',
      outcome,
    });
  if (change && outcome === 'ok')
    for (const f of (Array.isArray(item.changes) ? item.changes : []).slice(0, 12)) {
      const key =
        typeof f.path === 'string'
          ? safePath(
              (path.isAbsolute(f.path) && dir
                ? path.relative(dir, f.path)
                : f.path
              ).replaceAll('\\', '/'),
            )
          : '';
      if (key)
        events.push({
          ...meta,
          type: 'file.write',
          label: '已处理工作区文件变更',
          path: key,
          outcome,
        });
    }
  events.push({
    ...meta,
    type: 'tool.end',
    label:
      outcome === 'error'
        ? '工作区工具失败'
        : outcome === 'ok'
          ? '工作区工具执行完成'
          : '工作区工具已结束',
    outcome,
  });
  return events;
}
export async function runCodex({
  prompt,
  cwd,
  signal,
  onEvent,
  onUsage,
  onSummary,
  onPartial,
  options = {},
  timeoutMs = 15 * 60_000,
}) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd))
    throw new Error('必须指定任务工作区的绝对路径。');
  if (
    typeof prompt !== 'string' ||
    !prompt.trim() ||
    Buffer.byteLength(prompt) > maxPrompt
  )
    throw new Error('任务不能为空，且 UTF-8 编码后不能超过 64 KiB。');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60 * 60_000)
    throw new Error('任务时限应在一小时以内。');
  const dir = await realpath(cwd);
  if (!(await stat(dir)).isDirectory()) throw new Error('任务工作区必须是目录。');
  const cli = await trustedCLI(dir);
  const caps = await getCapabilities('codex'),
    selected = validateOptions(options, caps);
  const plan = selected.mode === 'plan';
  if (process.env.COLLAB_NATIVE_CODEX !== '1' || selected.auto || selected.plugins.length)
    throw Error('未批准使用受限的本机执行器。');
  const { settingsFor } = await import('./codex-text.mjs');
  const settings = await settingsFor(cli, dir, signal, { native: true });
  const profile = 'room_native_' + randomUUID().replaceAll('-', ''),
    scope = 'permissions.' + profile;
  settings.push(
    '-c',
    'default_permissions="' + profile + '"',
    '-c',
    scope +
      '.filesystem={":minimal"="read",":workspace_roots"="' +
      (plan ? 'read' : 'write') +
      '"}',
    '-c',
    scope + '.network.enabled=false',
  );
  if (win) settings.push('-c', 'windows.sandbox="elevated"');
  // Some Windows backends require global reads. Never switch to a broader policy.
  await verifyNativeScope(cli, dir, settings, profile, signal);
  if (onSummary || onPartial)
    settings.push(
      '-c',
      'model_reasoning_summary="auto"',
      '-c',
      'show_raw_agent_reasoning=false',
    );
  if (selected.model) settings.push('--model', selected.model);
  if (selected.effort)
    settings.push('-c', 'model_reasoning_effort="' + selected.effort + '"');
  if (plan)
    prompt =
      '此任务处于只读规划模式。只给出建议步骤，不执行任务或修改任何文件。\n' + prompt;
  if (signal?.aborted) throw new DOMException('任务已取消。', 'AbortError');
  return new Promise((resolve, reject) => {
    // An unattended run cannot request a permission exception. No shared daemon or extra roots.
    const args = [
      '--no-daemon',
      '-a',
      'never',
      'exec',
      '--ignore-rules',
      '--cd',
      dir,
      '--ephemeral',
      '--skip-git-repo-check',
      '--json',
      '--color',
      'never',
      '-c',
      'project_root_markers=[]',
      ...settings,
      '-',
    ];
    const child = spawn(cli, args, {
      cwd: dir,
      env: childEnv(),
      shell: false,
      windowsHide: true,
      detached: !win,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let pending = '',
      result = '',
      note = '',
      failure,
      closed = false,
      completing = false,
      lastStatus = '';
    const runId = randomUUID(),
      summaries = new Map();
    const summary = () => [...summaries.values()].join('\n\n').slice(0, 8000);
    const done = () => {
      try {
        if (summaries.size) onSummary?.(summary());
      } catch {}
      resolve(result);
    };
    const emit = (message, type = 'status') => {
      if (message === lastStatus) return;
      lastStatus = message;
      try {
        onEvent?.({ type, message });
      } catch {
        /* A UI listener cannot interrupt the task. */
      }
    };
    const stop = (err) => {
      if (!failure) {
        failure = err;
        if (!closed) killTree(child);
      }
    };
    const cancel = () => stop(new DOMException('任务已取消。', 'AbortError'));
    const timer = setTimeout(() => stop(new Error('Codex 任务已超时。')), timeoutMs);
    const cleanup = () => {
      closed = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    function hint(s) {
      if (
        /not logged in|login required|401 Unauthorized|missing.*api key|authentication required/i.test(
          s,
        )
      )
        note = '请检查服务账号的 Codex 登录状态。';
      else if (!note && /permission denied|access is denied|os error 5/i.test(s))
        note = '请检查服务账号的文件访问权限。';
      else if (!note && /connect|network|dns|stream disconnected/i.test(s))
        note = '请检查 Codex 服务连接。';
    }
    function line(raw) {
      if (!raw.trim() || failure) return;
      let event;
      try {
        event = JSON.parse(raw);
      } catch {
        return;
      }
      if (!event || typeof event !== 'object') return;
      if (event.type === 'thread.started') emit('Codex 会话已启动');
      if (event.type === 'turn.started') emit('Codex 正在处理任务');
      for (const entry of nativeItemEvents(event, { dir, runId }))
        try {
          onEvent?.({ type: 'event', message: entry.label, entry });
        } catch {}
      if (
        event.type === 'item.completed' &&
        event.item?.type === 'agent_message' &&
        event.item.phase === 'commentary' &&
        typeof event.item.text === 'string'
      )
        emit(event.item.text.slice(0, 420), 'commentary');

      const visible = codexPublicItem(event);
      if (visible?.kind === 'answer') result = visible.text;
      if (
        visible?.kind === 'summary' &&
        visible.text.trim() &&
        summaries.size < 40 &&
        summary().length < 8000
      ) {
        summaries.set(visible.id ?? summaries.size, visible.text.trim());
        try {
          onPartial?.({ summary: summary() });
        } catch {}
      }
      // Some Windows CLI builds keep helper processes and their inherited pipes open after
      // the terminal JSON event. The completed turn is authoritative for an ephemeral run.
      if (event.type === 'turn.completed' && result.trim() && !closed) {
        const u = event.usage;
        if (
          Number.isSafeInteger(u?.input_tokens) &&
          Number.isSafeInteger(u?.output_tokens)
        ) {
          try {
            onUsage?.({
              inputTokens: u.input_tokens,
              outputTokens: u.output_tokens,
              cachedTokens: u.cached_input_tokens || 0,
              ...(selected.contextWindow
                ? { contextWindow: selected.contextWindow }
                : {}),
            });
          } catch {}
        }
        completing = true;
        cleanup();
        const reaped = killTree(child);
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        void reaped.then(done);
      }
      if (event.type === 'error') hint(String(event.message || ''));
      if (event.type === 'turn.failed') {
        hint(String(event.error?.message || ''));
        stop(new Error('Codex 未能完成任务。' + note));
      }
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', hint);
    child.stdout.on('data', (chunk) => {
      if (failure) return;
      pending += chunk;
      let i;
      while ((i = pending.indexOf('\n')) !== -1) {
        if (i > maxLine) {
          stop(new Error('Codex 单条事件超出大小限制。'));
          break;
        }
        line(pending.slice(0, i));
        pending = pending.slice(i + 1);
      }
      if (pending.length > maxLine) stop(new Error('Codex 单条事件超出大小限制。'));
    });
    child.on('error', () => {
      cleanup();
      reject(failure || new Error('无法启动 Codex CLI。'));
    });
    child.on('close', (code) => {
      if (completing) return;
      cleanup();
      if (pending.trim()) line(pending);
      if (failure) return reject(failure);
      if (code !== 0) return reject(new Error('Codex 进程退出（' + code + '）。' + note));
      if (!result.trim()) return reject(new Error('Codex 未返回最终文本。'));
      done();
    });
    child.stdin.on('error', () => {
      /* close delivers a sanitized execution error if Codex exits early. */
    });
    child.stdin.end(prompt, 'utf8');
  });
}
