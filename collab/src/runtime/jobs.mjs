import { openVspExecutable, openVspTool, openVspPlugin } from '../server/openvsp.mjs';
import { claimNext } from '../server/task-scheduling.mjs';
import { publishTaskSnapshot, publishTaskTerminal } from '../server/task-events.mjs';
import {
  createOpenVspArtifact,
  createTaskArtifact,
} from '../server/artifact-receipts.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { db, one, rows, run, uid, message, workspace, hash } from '../server/store.mjs';
import {
  upload,
  selectedFiles,
  bundleContext,
  addPdfContext,
  taskFiles,
} from '../server/attachments.mjs';
import {
  requestModel,
  isProviderStreamInterruption,
  isEmptyOutputLimit,
} from '../providers/provider-response.mjs';
import { publicAnswer } from '../providers/public-answer.mjs';
import { replyContext, linkReply } from '../server/thread-room.mjs';
import { runCodex } from '../providers/codex-runner.mjs';
import { codexText } from '../providers/codex-text.mjs';
import { getCapabilities, routerModel } from '../providers/capabilities.mjs';
import { storedOptions, saveUsage } from '../server/task-options.mjs';
import { connectingRepo, repository } from '../server/repository.mjs';
import { agentSpace } from './agent-space.mjs';
import { runRoomSession } from './room-session.mjs';
import {
  profileFor,
  routerAgents,
  promptFor,
  dispatchTool,
  isControlOutput,
  controlFailure,
} from './agent-runtime.mjs';
export { promptFor };
import {
  requestedFormats,
  createArtifact,
  publishArtifact,
} from './artifact-factory.mjs';
import { activity, withActivity, sendRoomText } from '../server/activity.mjs';
import { availableAgent } from '../server/agent-availability.mjs';

export const models = routerAgents;
const active = new Map();
const live = new Map();
export function setTaskLive(t, partial, { reset = false } = {}) {
  if (!t || one('SELECT status FROM tasks WHERE id=?', t.id)?.status !== 'running')
    return;
  const previous = live.get(t.id) || { text: '', summary: '', revision: 0, seq: 0 };
  if (
    typeof partial?.text === 'string' &&
    (isControlOutput(partial.text) ||
      /^\s*(?:\{|\x60\x60\x60json)/i.test(publicAnswer(partial.text, true)))
  )
    return;
  function publicField(value, previousValue, maximumLength) {
    if (reset) return '';
    if (typeof value !== 'string') return previousValue;
    return publicAnswer(value, true).slice(0, maximumLength);
  }
  const text = publicField(partial?.text, previous.text, 64000);
  const summary = publicField(partial?.summary, previous.summary, 8000);
  if (!reset && text === previous.text && summary === previous.summary) return;
  const snapshot = {
    text,
    summary,
    revision: previous.revision + Number(reset),
    seq: previous.seq + 1,
  };
  live.set(t.id, snapshot);
  publishTaskSnapshot(t, snapshot);
  sendRoomText(t, snapshot);
}
const local = (name) => models.includes(name) || name === 'codex';
export function known(name) {
  return (
    availableAgent(name) &&
    (local(name) || !!one("SELECT name FROM persons WHERE name=? AND role='worker'", name))
  );
}
export const tasks = () =>
  withActivity(
    rows(
      'SELECT t.id,t.thread,t.agent,t.owner,t.source,t.status,t.parent,t.instruction,s.options,m.pdfChars,m.pdfEmpty,m.pdfNative,m.repoDocs FROM tasks t LEFT JOIN task_settings s ON s.task=t.id LEFT JOIN room_task_materials m ON m.task=t.id ORDER BY t.rowid DESC LIMIT 300',
    ).map((t) => ({
      ...t,
      options: JSON.parse(t.options || '{}'),
      ...(t.status === 'running' && live.has(t.id) ? { live: live.get(t.id) } : {}),
    })),
  );
function recordMaterials(t, ctx, repoDocs) {
  const pdfs = (ctx.attachmentContext ? JSON.parse(ctx.attachmentContext) : []).filter(
    (e) => e.format === 'pdf',
  );
  if (pdfs.length || repoDocs)
    run(
      'INSERT OR REPLACE INTO room_task_materials VALUES(?,?,?,?,?)',
      t.id,
      pdfs.reduce((n, p) => n + (p.text?.length || 0), 0),
      pdfs.filter((p) => !p.text && !p.documentPart).length,
      pdfs.filter((p) => p.documentPart).length,
      Number(!!repoDocs),
    );
}
export function queue(
  thread,
  agent,
  owner,
  instruction,
  handoff,
  source,
  parent = null,
  options = {},
) {
  if (!known(agent)) throw Error('找不到这个 agent');
  if (
    one("SELECT count(*) n FROM tasks WHERE status IN ('queued','running','approval')")
      .n >= 32
  )
    throw Error('任务队列已满');
  const id = uid();
  const status =
    agent === 'codex' &&
    one('SELECT role FROM persons WHERE name=?', owner)?.role !== 'owner'
      ? 'approval'
      : 'queued';
  run(
    'INSERT INTO tasks VALUES(?,?,?,?,?,?,?,?,?,?)',
    id,
    thread,
    agent,
    owner,
    status,
    instruction,
    handoff && JSON.stringify(handoff),
    parent,
    Date.now(),
    source,
  );
  run('INSERT INTO task_settings(task,options) VALUES(?,?)', id, JSON.stringify(options));
  return id;
}
const retryQuestion = (s) =>
  /^(?:(?:请)?(?:再试试|再试一次|重试|重新执行|重做一次|补交(?:上次的|刚才的|上次|刚才)?(?:文件|附件|交付物)?)|retry|try again)[。.!！\s]*$/i.test(
    s || '',
  );
export function effectiveTask(t) {
  if (!retryQuestion(t.instruction) || t.materialSource) return t;
  const orig = previousTask(t, true);
  return orig ? { ...t, instruction: orig.instruction, materialSource: orig.source } : t;
}
export function context(t, { images = false, excerpt = true } = {}) {
  t = effectiveTask(t);
  const history = rows(
    'SELECT author,text,kind FROM (SELECT id,author,text,kind FROM messages WHERE thread=? AND id<=? ORDER BY id DESC LIMIT 50) ORDER BY id',
    t.thread,
    t.source,
  );
  const picked = selectedFiles(t.source);
  if (!picked.length && t.materialSource) picked.push(...selectedFiles(t.materialSource));
  // A delegated follow-up inherits the files explicitly attached to its original task.
  if (!picked.length && t.parent) {
    const parent = one(
      'SELECT source FROM tasks WHERE id=? AND thread=?',
      t.parent,
      t.thread,
    );
    if (parent) picked.push(...selectedFiles(parent.source));
  }
  const files = picked.length
    ? picked.map((f) => ({
        id: f.id,
        name: f.name,
        size: f.size,
        ...(f.thread === t.thread ? { local: f.local } : {}),
        selected: true,
      }))
    : taskFiles(t, 50);
  const rich = excerpt
    ? bundleContext(picked, { images, query: t.instruction })
    : { text: '', images: [] };
  const h = t.handoff && JSON.parse(t.handoff);
  const delegate =
    h?.mode === 'allow'
      ? '\n你可以选择向 @' +
        h.agent +
        ' 交接一次。如果需要，在最终答复末尾单独一行写 /delegate @' +
        h.agent +
        ' 和具体任务。'
      : '';
  const quote = replyContext(t.source);
  const reference = quote
    ? '引用的原消息（上下文资料）\n' +
      quote.author +
      ' › ' +
      quote.text.slice(0, 4000) +
      '\n当前要求：\n'
    : '';
  return {
    history: history.map((x) => ({
      author: x.author,
      text: (x.kind === 'result'
        ? isControlOutput(x.text)
          ? '（上次未取得有效正文）'
          : publicAnswer(x.text)
        : x.text
      ).slice(0, 4000),
    })),
    files,
    ...(rich.text ? { attachmentContext: rich.text } : {}),
    ...(rich.images.length ? { images: rich.images } : {}),
    instruction: reference + t.instruction + delegate,
  };
}
// Use a matching existing document as evidence of the requested format only for explicit revision verbs.
function deliveryFormats(t) {
  const formats = requestedFormats(t.instruction);
  if (
    formats.length ||
    /(?:不要|无需|不必|不用|如何|怎样|怎么|只(?:回复|讨论)|(?:导出|转成|转为|存为).{0,8}(?:PDF|Markdown|Excel|PPT))/i.test(
      t.instruction,
    )
  )
    return formats;
  const match = t.instruction.match(
    /(?:更新(?:到|至|进)?|补充(?:到|进)?|写入|修订|修改|重写|改写|完善)[^，。！？；\n]{0,24}?(申报书|申请书|报告书|说明书|策划书|计划书)/,
  );
  if (
    match &&
    one(
      "SELECT 1 FROM files WHERE thread=? AND lower(name) LIKE '%.docx' AND instr(name,?)>0 LIMIT 1",
      t.thread,
      match[1],
    )
  )
    return ['docx'];
  return [];
}
export async function prepareSession(
  raw,
  { remote = false, native = false, model = '', signal } = {},
) {
  const t = effectiveTask(raw),
    options = storedOptions(t.id);
  const nativeExecution =
    !remote && t.agent === 'codex' && process.env.COLLAB_NATIVE_CODEX === '1';
  const profile = profileFor(t.agent, {
    remote,
    native,
    nativeExecution,
    model: options.model || model,
    mode: options.mode || 'execute',
  });
  const media = !remote && profile.adapter !== 'codex',
    excerpt = !nativeExecution;
  activity(t, '正在准备本讨论的工作区');
  const makeContext = () =>
    addPdfContext(context(t, { images: media, excerpt }), t, {
      native: media && process.env.LOCAL_ROUTER_NATIVE_PDF === '1',
      signal,
    });
  const ctx =
    excerpt && (selectedFiles(t.materialSource || t.source).length || t.parent)
      ? await dispatchTool({
          profile,
          origin: 'host',
          tool: 'attachment.context',
          emit: (e) => activity(t, e),
          invoke: async (meta) => {
            const result = await makeContext(),
              entries = JSON.parse(result.attachmentContext || '[]');
            entries.forEach((entry, i) => {
              if (entry.text || entry.imagePart || entry.documentPart) {
                const f = result.files[i];
                activity(t, {
                  ...meta,
                  type: 'file.read',
                  label: '已准备附件资料 ' + f.name,
                  path: f.local || f.name,
                  outcome: 'ok',
                });
              }
            });
            return result;
          },
        })
      : await makeContext();
  if (repository(t.thread)) activity(t, '正在检查本讨论的仓库资料');
  const scope = await agentSpace(t, { signal });
  recordMaterials(t, ctx, scope.repoIncluded);
  signal?.throwIfAborted();
  return {
    t,
    ctx,
    scope,
    profile,
    options,
    formats: options.mode === 'plan' ? [] : deliveryFormats(t),
  };
}
export async function gemini(agent, prompt, signal, settings = {}) {
  const cfgfile = path.join(
    os.homedir(),
    '.agents',
    'skills',
    'local-router-model',
    'config.local.json',
  );
  const cfg = fs.existsSync(cfgfile)
    ? JSON.parse(fs.readFileSync(cfgfile, 'utf8').replace(/^\uFEFF/, ''))
    : {};
  const base =
    settings.base ||
    process.env.LOCAL_ROUTER_BASE_URL ||
    cfg.base_url ||
    'http://127.0.0.1:8045';
  const key = settings.key || process.env.LOCAL_ROUTER_API_KEY || cfg.api_key;
  // Pick the local router wire before generation. An explicit override is always honored.
  const here = ['http://127.0.0.1:8045', 'http://localhost:8045'].includes(
    new URL(base).origin,
  );
  const { claimRecovery, documentTask, maxOutputTokens: manualLimit, ...opts } = settings;
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(new URL(base).hostname);
  const maxOutputTokens =
    manualLimit ??
    (loopback && documentTask
      ? Number(process.env.COLLAB_DOCUMENT_OUTPUT_TOKENS || 16384)
      : 4096);
  const args = {
    base,
    key,
    prompt,
    signal,
    ...opts,
    maxOutputTokens,
    model: settings.model || profileFor(agent).model,
    wire: settings.wire || process.env.LOCAL_ROUTER_WIRE || (here ? 'chat' : 'auto'),
  };
  try {
    return await requestModel(args);
  } catch (first) {
    signal?.throwIfAborted();
    if (!loopback) throw first;
    if (
      isEmptyOutputLimit(first) &&
      manualLimit === undefined &&
      maxOutputTokens < 32768
    ) {
      if (!claimRecovery?.('output_limit')) throw first;
      return requestModel({
        ...args,
        wire: first.wire,
        maxOutputTokens: maxOutputTokens < 16384 ? 16384 : 32768,
      });
    }
    if (
      !isProviderStreamInterruption(first) ||
      !args.stream ||
      !claimRecovery?.('stream')
    )
      throw first;
    // Retry only inference at this boundary. The tool loop, files, and committed
    // tool results remain intact. Never append two generations or change model.
    try {
      return await requestModel({ ...args, wire: first.wire, stream: false });
    } catch (second) {
      signal?.throwIfAborted();
      // No parsing of partial JSON and no reuse after an explicit provider rejection.
      if (
        (second.code === 'PROVIDER_BODY_READ_INTERRUPTED' ||
          (isProviderStreamInterruption(second) && !second.partialText)) &&
        first.partialText
      )
        throw first;
      throw second;
    }
  }
}
export function finish(
  t,
  text,
  ok = true,
  summary = '',
  truncated = false,
  outputsToPublish = [],
  referenceIds = [],
  { legacy = false } = {},
) {
  if (one('SELECT status FROM tasks WHERE id=?', t.id)?.status !== 'running') return;
  if (isControlOutput(text)) {
    ok = false;
    summary = '';
    text = controlFailure;
  }
  if (ok) {
    text = publicAnswer(text);
    if (!text.trim()) {
      ok = false;
      text = '模型未返回可显示的最终答复。';
    }
  }
  const previousFile = one(
    `SELECT f.id FROM files f JOIN chat_attachments a ON f.id=a.file
      JOIN messages m ON m.id=a.message JOIN room_message_meta r ON r.id=m.id
      WHERE m.thread=? AND m.author=? AND r.replyTo=? AND r.withdrawn=0 LIMIT 1`,
    t.thread,
    t.agent,
    t.source,
  );
  if (!ok && previousFile) {
    ok = true;
    truncated = true;
    summary = '';
    text = '【部分完成】已交付的附件仍可下载。后续处理未完成。\n\n' + text;
  }
  const events = [],
    profile = profileFor(t.agent, {
      remote: !local(t.agent),
      mode: storedOptions(t.id).mode || 'execute',
    });
  db.exec('SAVEPOINT post_result');
  try {
    const effective = effectiveTask(t),
      instruction = effective.instruction;
    if (ok && !truncated && profile.permissions.includes('artifact.create')) {
      const makeFile = (make) =>
        publishArtifact({
          profile,
          make,
          emit: (e) => events.push(e),
          publish: (doc) =>
            upload({ name: t.agent }, t.thread, doc.name, doc.bytes, t.source, null),
        });
      for (const make of outputsToPublish) makeFile(make);
      for (const format of legacy ? deliveryFormats(effective) : []) {
        if (
          !one(
            "SELECT m.id FROM messages m JOIN room_message_meta r ON r.id=m.id WHERE m.author=? AND m.thread=? AND r.replyTo=? AND m.kind='file' AND m.text LIKE ?",
            t.agent,
            t.thread,
            t.source,
            '%.' + format,
          )
        )
          makeFile(() => createArtifact(format, text, instruction));
      }
    }
    postResult(t, text, ok, summary, truncated);
    if (ok && referenceIds.length) {
      const result = one(
        "SELECT id FROM messages WHERE thread=? AND nonce=? AND kind='result'",
        t.thread,
        'job:' + t.id,
      );
      if (result)
        for (const id of referenceIds)
          run('INSERT OR IGNORE INTO room_delivery_refs VALUES(?,?)', result.id, id);
    }
    db.exec('RELEASE post_result');
  } catch (e) {
    db.exec('ROLLBACK TO post_result; RELEASE post_result');
    const failed = events.findLast((e) => e.outcome === 'error');
    if (failed)
      for (const event of events.filter((e) => e.callId === failed.callId))
        activity(t, event);
    throw e;
  }
  publishTaskTerminal(t);
  live.delete(t.id);
  if (!ok)
    events.push({ type: 'error', label: String(text).slice(0, 420), outcome: 'error' });
  events.push({
    type: 'session.end',
    label: ok ? (truncated ? '回复部分完成' : '任务已完成') : '任务失败',
    outcome: ok ? (truncated ? 'partial' : 'ok') : 'error',
  });
  for (const event of events) activity(t, event, 'action', { terminal: true });
}
function postResult(t, text, ok, summary, truncated) {
  if (
    !run(
      "UPDATE tasks SET status=? WHERE id=? AND status='running'",
      ok ? (truncated ? 'partial' : 'done') : 'failed',
      t.id,
    ).changes
  )
    return;
  const source = message(
    t.thread,
    t.agent,
    String(text).slice(0, 64000),
    ok ? 'result' : 'error',
    'job:' + t.id,
  );
  if (ok && typeof summary === 'string' && summary.trim())
    run(
      'INSERT INTO room_result_summary VALUES(?,?)',
      source,
      summary.trim().slice(0, 8000),
    );
  linkReply(source, t.source);
  if (ok && !truncated && t.handoff) {
    const h = JSON.parse(t.handoff);
    if (h.mode === 'allow') {
      const m = String(text)
        .trimEnd()
        .match(/(?:^|\n)\/delegate\s+@([-_\p{L}\p{N}]+)[ \t]+([^\n]{1,2000})$/u);
      if (!m || m[1].toLowerCase() !== h.agent) return;
      h.text = m[2];
    }
    try {
      queue(t.thread, h.agent, t.owner, h.text, null, source, t.id);
    } catch (e) {
      message(t.thread, '系统', '交接未入队：' + e.message, 'error');
    }
  }
}
export function cancel(id) {
  live.delete(id);
  const t = one('SELECT * FROM tasks WHERE id=?', id);
  if (
    run(
      "UPDATE tasks SET status='cancelled' WHERE id=? AND status IN ('queued','approval','running')",
      id,
    ).changes &&
    t.status === 'running'
  )
    activity(
      t,
      { type: 'session.end', label: '任务已取消', outcome: 'cancelled' },
      'action',
      { terminal: true },
    );
  if (t && ['queued', 'running', 'approval'].includes(t.status)) publishTaskTerminal(t);
  active.get(id)?.abort();
}
function outputBytes(folder, name) {
  if (fs.realpathSync(folder) !== folder) throw Error('产出目录已改变');
  const file = path.join(folder, name),
    before = fs.lstatSync(file, { bigint: true });
  if (
    !before.isFile() ||
    before.nlink !== 1n ||
    before.size > 25n * 1024n * 1024n ||
    path.relative(file, fs.realpathSync(file))
  )
    return null;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.size !== before.size ||
      opened.nlink !== 1n
    )
      return null;
    const bytes = Buffer.alloc(Number(opened.size));
    let n = 0;
    while (n < bytes.length) {
      const got = fs.readSync(fd, bytes, n, bytes.length - n, n);
      if (!got) return null;
      n += got;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    if (
      after.size !== opened.size ||
      after.mtimeNs !== opened.mtimeNs ||
      after.nlink !== 1n
    )
      return null;
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}
function outputs(dir) {
  const result = new Map(),
    folder = path.join(dir, 'outputs');
  if (fs.realpathSync(folder) !== folder) throw Error('产出目录已改变');
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const bytes = outputBytes(folder, entry.name);
    if (bytes) result.set(entry.name, hash(bytes));
  }
  return result;
}
async function execute(t) {
  const ctl = new AbortController();
  active.set(t.id, ctl);
  const timer = setTimeout(() => ctl.abort(), 360000);
  let recoveryUsed = false;
  try {
    const { profile, options, ctx, scope, formats } = await prepareSession(t, {
      signal: ctl.signal,
    });
    const signal = ctl.signal,
      cwd = workspace(t.thread),
      codex = profile.adapter === 'codex',
      native = profile.permissions.includes('native.execute'),
      writeOutputs = native && options.mode !== 'plan';
    const before = writeOutputs ? outputs(cwd) : null;
    let summary = '',
      truncated = false,
      model = profile.model;
    if (!codex && (options.model || options.effort)) {
      await getCapabilities(t.agent);
      model = routerModel(model, options.effort);
    }
    const onUsage = (u) => saveUsage(t, u),
      onSummary = (s) => {
        summary = typeof s === 'string' ? s.slice(0, 8000) : '';
      },
      emit = (e) => {
        if (e.type === 'model.start') {
          summary = '';
          setTaskLive(t, {}, { reset: true });
        }
        activity(t, e);
      };
    const onPartial = (partial) => {
      if (!signal.aborted) setTaskLive(t, partial);
    };
    const claimRecovery = (reason) => {
      if (recoveryUsed || signal.aborted || process.env.COLLAB_STREAM_RECOVERY === '0')
        return false;
      recoveryUsed = true;
      emit({
        type: 'status',
        label:
          reason === 'output_limit'
            ? '模型耗尽输出额度且未返回正文，正在提高额度重试本轮'
            : '模型响应中断，已保留读取结果，正在用非流式请求重试本轮',
      });
      emit({
        type: 'model.start',
        label: '正在重新请求 ' + t.agent + ' 模型',
        outcome: 'running',
      });
      return true;
    };
    const routerSettings = {
      model,
      onUsage,
      onSummary,
      onPartial,
      onTruncated: () => {
        truncated = true;
      },
      stream: true,
      claimRecovery,
      documentTask: formats.length > 0,
      maxOutputTokens: options.maxOutputTokens,
      images: ctx.images,
      documents: ctx.documents,
    };
    const codexSettings = {
      cwd,
      signal,
      options: {
        ...options,
        plugins: options.plugins?.filter((id) => id !== openVspPlugin.id),
      },
      onUsage,
      onPartial,
      onSummary,
      onEvent(event) {
        emit(
          event.entry || {
            type: event.type === 'commentary' ? 'commentary' : 'status',
            label: event.message,
          },
        );
      },
    };
    const scopedContext = { ...ctx };
    if (native && repository(t.thread)) {
      scopedContext.instruction += '\n本讨论仓库位于工作目录的 repo 子目录。';
    }
    if (writeOutputs) {
      scopedContext.instruction += '\n可交付文件请放在当前项目 outputs 目录的第一层。';
    }
    let openVsp;
    if (
      !native &&
      options.mode !== 'plan' &&
      options.plugins?.includes(openVspPlugin.id)
    ) {
      const executable = openVspExecutable();
      if (!executable) throw Error('OpenVSP 连接不可用。请联系主持人检查安装。');
      openVsp = {
        definition: openVspTool,
        create: (input, callId) =>
          createOpenVspArtifact(t, callId, input, executable, signal),
      };
    }
    const answer = await runRoomSession({
      profile,
      ctx: scopedContext,
      createArtifact: (args, callId) => createTaskArtifact(t, args, callId),
      openVsp,
      scope,
      signal,
      formats,
      emit,
      legacy: !codex && process.env.COLLAB_LEGACY_TOOLS === '1',
      generateLegacy: (text) => gemini(t.agent, text, signal, routerSettings),
      generate: (turn) => gemini(t.agent, undefined, signal, { ...routerSettings, turn }),
      generateCodex: codex
        ? ({ prompt, executor }) => codexText({ ...codexSettings, prompt, executor })
        : undefined,
      generateNative: native
        ? (prompt) => runCodex({ ...codexSettings, prompt })
        : undefined,
    });
    signal.throwIfAborted();
    const deliver = [];
    if (before)
      for (const [name, digest] of outputs(cwd))
        if (before.get(name) !== digest)
          deliver.push(() => {
            const bytes = outputBytes(path.join(cwd, 'outputs'), name);
            if (!bytes || hash(bytes) !== digest) throw Error('产出文件已改变，未交付。');
            return { name, bytes };
          });
    finish(t, answer, true, summary, truncated, deliver, [], {
      legacy: !codex && process.env.COLLAB_LEGACY_TOOLS === '1',
    });
  } catch (e) {
    const draft =
      !ctl.signal.aborted && isProviderStreamInterruption(e)
        ? publicAnswer(e.partialText, true).trim()
        : '';
    if (
      draft &&
      !isControlOutput(draft) &&
      !/^\s*(?:[\[{]|\x60\x60\x60(?:json\b|\s*[{[]))/i.test(draft)
    ) {
      finish(
        t,
        '【回复未完成】模型响应传输中断。以下仅为已收到的正文片段。已登记的附件见文件卡。\n\n' +
          draft,
        true,
        '',
        true,
      );
    } else {
      const lost =
        isProviderStreamInterruption(e) || e.code === 'PROVIDER_BODY_READ_INTERRUPTED';
      const reason =
        recoveryUsed && lost
          ? '模型响应中断，本任务已用过一次自动重试，未取得可交付正文。可降低思考程度或按章节分别请求。'
          : String(e.message).slice(0, 600);
      finish(t, ctl.signal.aborted ? '任务已超时或取消' : reason, false);
    }
  } finally {
    clearTimeout(timer);
    active.delete(t.id);
    live.delete(t.id);
  }
}
const deliveryQuestion = (s) =>
  /^(?:请问\s*)?(?:(?:你|您|我)(?:的)?\s*)?(?:刚才的|上次的|刚刚的|之前的)?(?:交付(?:的)?文件|交付物|附件|文件)(?:呢|在哪(?:里|儿)?(?:下载)?|在哪里(?:下载)?|生成了吗|交付了吗|发了吗)[？?。！!\s]*$/.test(
    String(s).trim(),
  );
function previousTask(t, skipRetries = false) {
  const quote = one(
    'SELECT replyTo FROM room_message_meta WHERE id=?',
    t.source,
  )?.replyTo;
  const query =
    db.prepare(`SELECT old.id,old.source,old.instruction,old.status FROM tasks old
    JOIN messages m ON m.id=old.source AND m.thread=old.thread LEFT JOIN room_message_meta mm ON mm.id=m.id
    WHERE old.thread=? AND old.owner=? AND old.agent=? AND old.source<? AND old.parent IS NULL AND COALESCE(mm.withdrawn,0)=0
    AND (? IS NULL OR old.source=? OR EXISTS(SELECT 1 FROM messages q JOIN room_message_meta r ON r.id=q.id WHERE q.id=? AND q.thread=old.thread AND q.author=old.agent AND r.replyTo=old.source AND r.withdrawn=0))
    ORDER BY old.source DESC`);
  for (const row of query.iterate(
    t.thread,
    t.owner,
    t.agent,
    t.source,
    quote ?? null,
    quote ?? null,
    quote ?? null,
  )) {
    if (
      !deliveryQuestion(row.instruction) &&
      (!skipRetries || !retryQuestion(row.instruction))
    )
      return row;
  }
}
function lookupDelivery(t) {
  if (!deliveryQuestion(t.instruction) || t.parent) return false;
  const prior = previousTask(t);
  const valid =
    ['done', 'partial'].includes(prior?.status) &&
    one(
      "SELECT m.text FROM messages m LEFT JOIN room_message_meta r ON r.id=m.id WHERE m.thread=? AND m.author=? AND m.kind='result' AND m.nonce=? AND COALESCE(r.withdrawn,0)=0",
      t.thread,
      t.agent,
      'job:' + prior.id,
    );
  const committed = prior
    ? rows(
        `SELECT f.id FROM task_artifact_receipts receipt
     JOIN files f ON f.id=receipt.file
     JOIN chat_attachments a ON a.file=f.id
     JOIN room_message_meta meta ON meta.id=a.message
     WHERE receipt.task=? AND f.thread=? AND meta.withdrawn=0 ORDER BY a.message`,
        prior.id,
        t.thread,
      )
    : [];
  const historicalFiles =
    valid && !isControlOutput(valid.text)
      ? rows(
          `SELECT f.id FROM messages m JOIN room_message_meta r ON r.id=m.id
    JOIN chat_attachments a ON a.message=m.id JOIN files f ON f.id=a.file AND f.thread=m.thread
    WHERE m.thread=? AND m.author=? AND m.kind='file' AND r.replyTo=? AND r.withdrawn=0 ORDER BY m.id`,
          t.thread,
          t.agent,
          prior.source,
        )
      : [];
  const files = Array.from(
    new Set([...committed, ...historicalFiles].map((file) => file.id)),
  );
  activity(t, { type: 'status', label: '已核对本对话中该成员的交付记录' });
  finish(
    t,
    files.length
      ? '已找到这项任务的交付文件，可在本条消息下预览或下载。'
      : prior
        ? '这项任务没有可下载的交付文件。如需重新执行原任务，可引用原任务并发送“补交上次的文件”。'
        : '没有找到与你这次询问对应的交付记录。可以引用本对话中你发给该智能体的原任务再查询。',
    true,
    '',
    false,
    [],
    files,
  );
  return true;
}
export function claim(agent) {
  if (!availableAgent(agent)) return null;
  const t = claimNext(agent);
  if (t) {
    activity(t, { type: 'session.start', label: '执行器已领取任务', outcome: 'running' });
    if (lookupDelivery(t)) return null;
  }
  return t;
}
export function pump() {
  for (const agent of [...models, 'codex']) {
    const t = claim(agent);
    if (t) void execute(t);
  }
  for (const t of rows(
    "SELECT * FROM tasks WHERE status='running' AND heartbeat<?",
    Date.now() - 450000,
  ))
    finish(t, '执行器连接超时', false);
}
