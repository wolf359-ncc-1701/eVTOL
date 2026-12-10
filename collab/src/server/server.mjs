import http from 'node:http';
import { bridgeChat, bridgeResponse } from './responses-bridge.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { db, data, root, one, rows, run, uid, hash, account, message } from './store.mjs';
import {
  models,
  tasks,
  queue,
  known,
  claim,
  context,
  prepareSession,
  promptFor,
  finish,
  setTaskLive,
  cancel,
  pump,
} from '../runtime/jobs.mjs';
import {
  builtinAgents,
  artifactHint,
  dispatchTool,
  toolAccess,
  workspaceOperation,
  profileFor,
} from '../runtime/agent-runtime.mjs';
import { publicAnswer } from '../providers/public-answer.mjs';
import { activity, activityStream } from './activity.mjs';
import {
  available,
  selectOptions,
  updateWorkerCaps,
  storedOptions,
  saveUsage,
  lastUsage,
} from './task-options.mjs';
import { connectRepository, repository } from './repository.mjs';
import { getMetrics } from './metrics.mjs';
import { workerKit } from './worker-kit.mjs';
import {
  availableAgent,
  agentAvailabilityEvents,
  agentStatuses,
  enabledAgentNames,
  configuredDisabledAgents,
  setAgentAvailability,
} from './agent-availability.mjs';
import {
  roomThreads,
  roomMessages,
  roomMembers,
  touchMember,
  recordCreator,
  applyThreadAction,
  associate,
  validateReply,
  linkReply,
  withdraw,
} from './thread-room.mjs';
import {
  upload,
  bundleFile,
  selectedFiles,
  addPdfContext,
  attachmentMessages,
  roomFiles,
  deleteRoomFile,
  removeAttachment,
  preview,
  streamMedia,
} from './attachments.mjs';
import { parseCompletedResponse } from '../providers/provider-response.mjs';
import { createTaskArtifact } from './artifact-receipts.mjs';

const port = Number(process.env.PORT || 8787);
const allowLegacyTools = process.env.COLLAB_LEGACY_TOOLS === '1';
const maximumWorkerArtifactBytes = 256 * 1024;
const maximumWorkerArtifactEnvelope = 6 * maximumWorkerArtifactBytes + 4096;
const validToolCallId = (id) =>
  typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(id);
const workerScopes = new Map();
setInterval(() => {
  for (const [id] of workerScopes)
    if (one('SELECT status FROM tasks WHERE id=?', id)?.status !== 'running')
      workerScopes.delete(id);
}, 30000).unref();
const bad = (status, msg) => {
  throw Object.assign(Error(msg), { status });
};
function reply(res, obj, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
async function body(req, limit = 100000) {
  const chunks = [];
  let n = 0;
  for await (const chunk of req) {
    n += chunk.length;
    if (n > limit) bad(413, '内容过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function json(req, limit) {
  try {
    return JSON.parse((await body(req, limit)).toString());
  } catch (e) {
    if (e.status) throw e;
    bad(400, 'JSON 格式错误');
  }
}
function field(v, max = 24000) {
  if (typeof v !== 'string' || !v.trim() || v.length > max)
    bad(400, '字段为空或超出长度');
  return v.trim();
}
function thread(id) {
  if (!one('SELECT id FROM threads WHERE id=?', String(id))) bad(404, '讨论不存在');
  return id;
}
function requireOwner(me) {
  if (me.role !== 'owner') bad(403, '需要项目主持人');
}
function fileResponse(res, f) {
  if (!f) bad(404, '附件不存在');
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': f.size,
    'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(f.name),
  });
  const stream = fs.createReadStream(path.join(data, 'attachments', f.id));
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}
const release = JSON.parse(fs.readFileSync(path.join(root, 'release.json'), 'utf8'));
const staticFiles = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
  '/guide': ['guide.html', 'text/html'],
  '/room-release.js': ['room-release.js', 'text/javascript'],
  '/room-files.js': ['room-files.js', 'text/javascript'],
};
staticFiles['/room-marked.js'] = ['room-marked.js', 'text/javascript'];
staticFiles['/room-format.js'] = ['room-format.js', 'text/javascript'];
// One running process serves one complete release, including during staging of the next one.
const assets = new Map(
  Object.entries(staticFiles).map(([url, [name, type]]) => {
    let source = fs.readFileSync(path.join(root, 'src', 'web', name), 'utf8');
    if (url === '/') source = source.replaceAll('__ROOM_RELEASE__', release.version);
    if (url === '/room-release.js')
      source =
        'window.roomLoadedVersion=' + JSON.stringify(release.version) + ';\n' + source;
    return [url, { type, bytes: Buffer.from(source) }];
  }),
);
async function handle(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  const url = new URL(req.url, 'http://localhost'),
    p = url.pathname,
    post = req.method === 'POST';
  if (req.method !== 'GET' && !post) bad(405, '方法无效');
  if (post && req.headers.origin && new URL(req.headers.origin).host !== req.headers.host)
    bad(403, '来源不匹配');
  if (!post && Object.hasOwn(staticFiles, p)) {
    const { type, bytes } = assets.get(p);
    res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
    return res.end(bytes);
  }
  if (!post && p === '/health') return reply(res, { ok: true, version: release.version });
  if (post && p === '/api/login') {
    const t = field((await json(req)).token, 128);
    if (
      !one(
        "SELECT name FROM persons WHERE hash=? AND role IN ('member','owner')",
        hash(t),
      )
    )
      bad(401, '邀请凭据无效');
    res.setHeader(
      'Set-Cookie',
      'collab=' +
        encodeURIComponent(t) +
        '; Path=/; HttpOnly; SameSite=Strict' +
        (req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''),
    );
    return reply(res, { ok: true });
  }
  const token =
    req.headers.authorization?.replace(/^Bearer /, '') ||
    req.headers.cookie?.match(/(?:^|;\s*)collab=([\w-]+)/)?.[1];
  const me = token && one('SELECT name,role FROM persons WHERE hash=?', hash(token));
  if (!me) bad(401, '请先登录');
  if (me.role === 'bridge') {
    // The tailnet proxy blocks the raw /v1/ prefix. Only accept the same canonical route here.
    if (req.url.split('?')[0] !== p) bad(403, '此凭据只支持标准接口路径');
    if (post && p === '/v1/responses') return bridgeResponse(req, res, me, json);
    if (!post && p === '/v1/models')
      return reply(res, {
        object: 'list',
        data: [{ id: 'project-codex', object: 'model', owned_by: 'project-room' }],
      });
    if (!post || p !== '/v1/chat/completions') bad(403, '此凭据仅用于群聊模型');
    return bridgeChat(req, res, me, json);
  }
  if (me.role === 'worker') {
    if (!availableAgent(me.name.toLowerCase()))
      bad(403, '此执行器已停用。请联系主持人恢复。');
    if (builtinAgents.includes(me.name.toLowerCase()))
      bad(403, 'Built-in agents cannot use worker credentials.');
    if (!p.startsWith('/api/worker/')) bad(403, '执行器凭据只可领取其任务');
    run('UPDATE persons SET seen=? WHERE name=?', Date.now(), me.name);
    if (post && p === '/api/worker/claim') {
      const raw = await body(req);
      let reported = false,
        reader = false,
        structured = false,
        native = false,
        nativeTools = false,
        artifactTools = false,
        liveUpdates = false,
        legacy = false,
        outputLimit = false;
      if (raw.length) {
        let packet;
        try {
          packet = JSON.parse(raw);
        } catch {
          bad(400, '能力数据格式无效');
        }
        if (packet?.capabilities) {
          native = packet.adapter === 'codex';
          outputLimit = !native && packet.capabilities.outputLimit === true;
          updateWorkerCaps(me.name, {
            ...packet.capabilities,
            adapter: native ? 'codex' : 'provider',
          });
          reported = true;
          reader = packet.roomReader === 1;
          nativeTools =
            reader && [3, 4].includes(packet.runtime) && packet.nativeTools === true;
          artifactTools =
            nativeTools && packet.runtime === 4 && packet.artifactTools === true;
          liveUpdates = nativeTools && packet.liveUpdates === 1;
          structured = nativeTools || packet.runtime === 2;
        }
        legacy =
          allowLegacyTools && (packet?.runtime === 2 || packet?.runtime === undefined);
      }
      if (!raw.length) legacy = allowLegacyTools;
      if (!reported) run('DELETE FROM worker_capabilities WHERE name=?', me.name);
      const t = claim(me.name);
      if (!t) return reply(res, { task: null });
      const options = storedOptions(t.id);
      if (
        (!nativeTools && !legacy) ||
        (nativeTools && !artifactTools && options.mode !== 'plan') ||
        (!reported && Object.keys(options).length) ||
        (options.maxOutputTokens !== undefined && !outputLimit)
      ) {
        finish(
          t,
          '远程执行器版本过旧，无法应用本次设置。请从加入指南下载新版执行器。',
          false,
        );
        return reply(res, { task: null });
      }
      try {
        const {
          ctx: packet,
          scope,
          profile,
          formats,
        } = await prepareSession(t, { remote: true, native });
        if (one('SELECT status FROM tasks WHERE id=?', t.id)?.status !== 'running')
          return reply(res, { task: null });
        workerScopes.set(t.id, {
          scope,
          profile,
          nativeTools,
          artifactTools,
          liveUpdates,
          ack: 0,
          modelStarted: false,
          legacy,
          calls: 0,
          artifactCalls: new Set(),
          events: 0,
          grantIds: new Set(packet.files.map((f) => f.id)),
        });
        if (!structured) packet.instruction += artifactHint(formats);
        if (!reader && scope.overview)
          packet.history.push({
            author: '本讨论工作区资料',
            text: scope.overview.slice(0, 3900),
          });
        return reply(res, {
          task: {
            id: t.id,
            thread: t.thread,
            agent: t.agent,
            formats,
            runtime: artifactTools ? 4 : nativeTools ? 3 : 2,
            ...(liveUpdates ? { liveUpdates: 1 } : {}),
            options,
            ...packet,
            workspaceContext: scope.overview,
            ...(legacy ? { legacyTools: true } : {}),
          },
        });
      } catch (e) {
        finish(t, e.message, false);
        return reply(res, { task: null });
      }
    }
    if (post && p === '/api/worker/workspace') {
      const v = await json(req),
        t = one(
          "SELECT * FROM tasks WHERE id=? AND agent=? AND status='running'",
          String(v.id),
          me.name,
        ),
        s = t && workerScopes.get(t.id);
      if (!s) bad(403, '仅可读取自己正在执行的任务的工作区');
      if (
        !['read', 'list', 'search', 'check'].includes(v.op) ||
        typeof v.key !== 'string' ||
        v.key.length > 300 ||
        (v.offset != null && (!Number.isSafeInteger(v.offset) || v.offset < 0))
      )
        bad(400, '无效的工作区请求');
      if (s.nativeTools && !validToolCallId(v.callId)) bad(400, '无效的工具调用编号');
      if (++s.calls > (s.nativeTools ? 24 : 8)) bad(429, '本次工作区读取次数已满');
      let output;
      try {
        output = await dispatchTool({
          profile: s.profile,
          tool: 'workspace.' + v.op,
          callId: s.nativeTools ? v.callId : undefined,
          path: ['read', 'check'].includes(v.op) ? v.key : '',
          emit: (e) => activity(t, e),
          invoke: () => workspaceOperation(s.scope, v.op, v.key, v.offset || 0),
        });
      } catch {
        bad(404, '不能读取本讨论的指定项目');
      }
      if (one('SELECT status FROM tasks WHERE id=?', t.id)?.status !== 'running')
        bad(403, '任务已结束');
      return reply(res, { text: String(output).slice(0, 10000) });
    }
    if (post && p === '/api/worker/artifact') {
      if (Number(req.headers['content-length']) > maximumWorkerArtifactEnvelope) {
        res.setHeader('Connection', 'close');
        bad(413, '内容过大');
      }
      const v = await json(req, maximumWorkerArtifactEnvelope);
      const t = one(
        "SELECT * FROM tasks WHERE id=? AND agent=? AND status='running'",
        String(v?.id),
        me.name,
      );
      const s = t && workerScopes.get(t.id);
      if (!s?.artifactTools || !toolAccess(s.profile, 'artifact.create', 'host'))
        bad(403, '仅可为自己正在执行且获授权的任务创建文件');
      const { callId, filename, format, content } = v;
      if (
        !validToolCallId(callId) ||
        typeof filename !== 'string' ||
        filename.length > 100 ||
        !['md', 'docx', 'csv', 'txt'].includes(format) ||
        typeof content !== 'string' ||
        !content.trim()
      )
        bad(400, '无效的交付文件请求');
      if (Buffer.byteLength(content) > maximumWorkerArtifactBytes) bad(413, '内容过大');
      if (!s.artifactCalls.has(callId)) {
        if (++s.calls > 24) bad(429, '本次工具调用次数已满');
        s.artifactCalls.add(callId);
      }
      let receipt;
      try {
        receipt = createTaskArtifact(t, { filename, format, content }, callId);
      } catch (error) {
        bad([409, 410].includes(error.status) ? error.status : 400, '无法生成交付文件');
      }
      return reply(res, receipt);
    }
    const workerFile = p.match(/^\/api\/worker\/files\/([\w-]+)\/([\w-]+)$/);
    if (!post && workerFile) {
      const task = one(
        "SELECT * FROM tasks WHERE id=? AND agent=? AND status='running'",
        workerFile[1],
        me.name,
      );
      const manifest = task && workerScopes.get(task.id)?.grantIds;
      const f =
        manifest?.has(workerFile[2]) &&
        one('SELECT * FROM files WHERE id=?', workerFile[2]);
      if (f) {
        const meta = { callId: uid(), tool: 'attachment.download', path: f.name };
        activity(task, {
          ...meta,
          type: 'tool.start',
          label: '正在向执行器传送附件',
          outcome: 'running',
        });
        res.once('finish', () => {
          activity(task, {
            ...meta,
            type: 'file.read',
            label: '已向执行器传送附件',
            outcome: 'ok',
          });
          activity(task, {
            ...meta,
            type: 'tool.end',
            label: '附件传送完成',
            outcome: 'ok',
          });
        });
        res.once('close', () => {
          if (!res.writableFinished)
            activity(task, {
              ...meta,
              type: 'tool.end',
              label: '附件传送中断',
              outcome: 'error',
            });
        });
      }
      return fileResponse(res, f);
    }
    if (post && ['/api/worker/finish', '/api/worker/pulse'].includes(p)) {
      const v = await json(req),
        t = one('SELECT * FROM tasks WHERE id=? AND agent=?', String(v?.id), me.name);
      if (!t) bad(404, '任务不存在');
      if (p.endsWith('/pulse')) {
        const s = workerScopes.get(t.id);
        if (t.status !== 'running' || !s) return reply(res, { status: t.status });
        const accepted = !s.liveUpdates || v.seq === s.ack + 1;
        if (accepted && Array.isArray(v.events)) {
          // A worker can report public commentary and model requests. Only the host
          // emits tool, command, file and artifact receipts from actual operations.
          for (const e of v.events.slice(0, 48)) {
            if (s.liveUpdates && e?.type === 'model.start') {
              s.modelStarted = true;
              setTaskLive(t, { text: '', summary: '' }, { reset: true });
            }
            if (s.events >= 180) continue;
            let event;
            if (e?.type === 'commentary' && typeof e.label === 'string')
              event = { type: 'commentary', label: publicAnswer(e.label).slice(0, 300) };
            if (e?.type === 'model.start')
              event = {
                type: 'model.start',
                label: '远程执行器正在请求模型',
                outcome: 'running',
              };
            if (event) {
              s.events++;
              activity(t, event);
            }
          }
        }
        if (s.liveUpdates && accepted) {
          if (
            s.modelStarted &&
            v.live &&
            typeof v.live === 'object' &&
            !Array.isArray(v.live)
          ) {
            const { text, summary } = v.live;
            if (
              (text === undefined || typeof text === 'string') &&
              (summary === undefined || typeof summary === 'string')
            )
              setTaskLive(t, {
                text: text?.slice(0, 64000),
                summary:
                  typeof summary === 'string'
                    ? publicAnswer(summary.slice(0, 8000), true)
                    : undefined,
              });
          }
          s.ack = v.seq;
        }
        run(
          "UPDATE tasks SET heartbeat=? WHERE id=? AND status='running'",
          Date.now(),
          t.id,
        );
        if (
          v.action &&
          !s.liveUpdates &&
          [
            '正在读取指定附件',
            '正在请求模型',
            '正在运行远程 Codex',
            '正在执行工作区命令',
            '正在修改工作区文件',
            '正在调用工具',
            '正在协调子任务',
            '正在查询资料',
          ].includes(v.action)
        )
          activity(t, '远程执行器报告：' + v.action);
        return reply(res, { status: t.status, ...(s.liveUpdates ? { ack: s.ack } : {}) });
      }
      if (t.status === 'running') {
        let out;
        if (v.response != null) {
          if (v.text != null || v.ok === false) bad(400, '请提供单一已完成的模型响应');
          try {
            out = parseCompletedResponse(v.response);
          } catch {
            bad(400, '无有效的已完成 Responses 文本答复');
          }
        }
        const result = field(out?.text ?? v.text, 64000),
          summary = out?.summary ?? v.reasoningSummary;
        if (summary != null && (typeof summary !== 'string' || summary.length > 8000))
          bad(400, '思考摘要过长或格式无效');
        if (out?.usage || v.usage) saveUsage(t, out?.usage || v.usage);
        try {
          finish(t, result, v.ok !== false, summary, v.truncated === true, [], [], {
            legacy: workerScopes.get(t.id)?.legacy === true,
          });
        } catch {
          finish(t, '文件交付未完成，请检查生成的正文。', false);
        }
        workerScopes.delete(t.id);
      }
      return reply(res, { ok: true });
    }
    bad(404, '接口不存在');
  }
  if (!post && p === '/api/activity')
    return activityStream(res, thread(url.searchParams.get('thread')), me.name);
  if (!post && p === '/api/worker-kit') {
    const archive = workerKit();
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': archive.length,
      'Content-Disposition': 'attachment; filename="project-room-worker.zip"',
    });
    return res.end(archive);
  }
  if (!post && p === '/api/tools') {
    const tid = thread(url.searchParams.get('thread')),
      agent = url.searchParams.get('agent') || 'codex',
      owner = me.role === 'owner';
    if (!known(agent)) bad(404, '未注册的 agent');
    const caps = await available(agent, owner);
    const selected =
      caps.models.find((m) => m.id === url.searchParams.get('model')) || caps.models[0];
    const ctx = context({
      thread: tid,
      source: Number.MAX_SAFE_INTEGER,
      instruction: '',
    });
    const attachmentBytes = models.includes(agent)
      ? ctx.files
          .slice(0, 6)
          .filter(
            (f) =>
              /\.(txt|md|json|csv|py|js|ts|yaml|yml)$/i.test(f.name) && f.size <= 32000,
          )
          .reduce((n, f) => n + f.size, 0)
      : 0;
    const draftBaseTokens = Math.ceil(
      (Buffer.byteLength(promptFor(ctx)) + attachmentBytes) / 3,
    );
    let usage = lastUsage(tid, agent);
    if (
      !usage ||
      (selected && usage.requestedModel && usage.requestedModel !== selected.id)
    ) {
      usage = {
        model: selected?.id || agent,
        contextWindow: selected?.contextWindow,
        estimatedContextTokens: draftBaseTokens,
      };
    }
    const metrics = await getMetrics({ thread: tid, agent, usage, owner });
    metrics.context.draftBaseTokens = draftBaseTokens;
    metrics.context.draftWindow =
      selected?.contextWindow ||
      (!url.searchParams.get('model') || usage.model?.startsWith(selected?.id || '!')
        ? metrics.context.window
        : null);
    const profile = profileFor(agent, {
      remote: !models.includes(agent) && agent !== 'codex',
      native: caps.adapter === 'codex',
      model: selected?.id || '',
      nativeExecution: agent === 'codex' && process.env.COLLAB_NATIVE_CODEX === '1',
    });
    return reply(res, { ...caps, metrics, repository: repository(tid), profile });
  }
  if (post && p === '/api/repository') {
    requireOwner(me);
    const v = await json(req),
      tid = thread(v.thread);
    const repo = await connectRepository(tid, field(v.url, 280));
    return reply(res, { ...repo, repository: repo });
  }
  if (!post && p === '/api/state') {
    touchMember(me.name);
    const messages = attachmentMessages(roomMessages()),
      invalidTasks = new Set(),
      invalidFiles = new Set();
    for (const m of messages) {
      if (!m.invalidDelivery) continue;
      if (m.taskId != null) invalidTasks.add(m.taskId);
      for (const id of [m.fileId, ...(m.fileIds || [])])
        if (id != null) invalidFiles.add(id);
    }
    if (invalidTasks.size) {
      const artifacts = db.prepare(
        "SELECT json_extract(event,'$.fileId') AS file FROM room_activity WHERE task=? AND json_extract(event,'$.type')='artifact'",
      );
      for (const task of invalidTasks)
        for (const { file } of artifacts.all(task)) if (file) invalidFiles.add(file);
    }
    const taskList = tasks().map((t) =>
      invalidTasks.has(t.id)
        ? {
            ...t,
            status: 'failed',
            invalidDelivery: true,
            activity: t.activity?.map((e) =>
              e.type === 'session.end'
                ? { ...e, label: '历史交付无效', outcome: 'error' }
                : e.type === 'artifact' && invalidFiles.has(e.fileId)
                  ? { ...e, label: '历史交付文件无效', outcome: 'error' }
                  : e,
            ),
          }
        : t,
    );
    const files = roomFiles(me).map((f) =>
      invalidFiles.has(f.id) ? { ...f, invalidDelivery: true } : f,
    );
    return reply(res, {
      me,
      release,
      members: roomMembers(),
      threads: roomThreads(me),
      agents: [
        ...enabledAgentNames(builtinAgents).map((name) => ({ name, online: null })),
        ...rows("SELECT name,seen FROM persons WHERE role='worker'")
          .filter((x) => enabledAgentNames([x.name]).length)
          .map((x) => ({
          name: x.name,
          online: Date.now() - x.seen < 30000,
        })),
      ],
      agentStatuses: agentStatuses(),
      agentEvents: agentAvailabilityEvents().slice(-20).reverse(),
      messages,
      tasks: taskList,
      files,
    });
  }
  if (post && p === '/api/thread-action')
    return reply(res, applyThreadAction(me, await json(req)));
  if (post && p === '/api/agent-availability') {
    requireOwner(me);
    const request = await json(req);
    const statuses = setAgentAvailability({ ...request, operator: me.name });
    if (request.enabled === false)
      for (const task of rows(
        "SELECT id FROM tasks WHERE agent=? AND status IN ('queued','approval','running')",
        String(request.agent).toLowerCase(),
      ))
        cancel(task.id);
    return reply(res, {
      statuses,
      events: agentAvailabilityEvents().slice(-20).reverse(),
    });
  }
  if (post && p === '/api/associate') {
    const v = await json(req);
    return reply(res, associate(me, v.agent, v.member));
  }
  if (post && p === '/api/withdraw') {
    const { id } = await json(req);
    db.exec('SAVEPOINT retract_file');
    let active;
    try {
      active = withdraw(me, id);
      removeAttachment(Number(id));
      db.exec('RELEASE retract_file');
    } catch (e) {
      db.exec('ROLLBACK TO retract_file; RELEASE retract_file');
      throw e;
    }
    for (const task of active) cancel(task);
    return reply(res, { ok: true });
  }
  if (post && p === '/api/threads') {
    const id = uid(),
      title = field((await json(req)).title, 80);
    db.exec('BEGIN');
    try {
      run('INSERT INTO threads VALUES(?,?)', id, title);
      recordCreator(id, me.name);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    return reply(res, { id });
  }
  if (post && p === '/api/invite') {
    requireOwner(me);
    const v = await json(req),
      name = field(v.name, 32),
      role = v.role;
    if (!['member', 'worker'].includes(role) || !/^[-_\p{L}\p{N}]{1,32}$/u.test(name))
      bad(400, '名称仅限文字、数字、短横线和下划线');
    if (known(name.toLowerCase()) || one('SELECT name FROM persons WHERE name=?', name))
      bad(409, '名称已使用');
    const baseFile = path.join(data, 'invite-base.txt');
    const login = role === 'worker' ? name.toLowerCase() : name;
    db.exec('BEGIN');
    let issued;
    try {
      issued = account(login, role);
      if (role === 'worker' && v.member) associate(me, login, v.member);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    return reply(res, {
      token: issued,
      baseUrl: fs.existsSync(baseFile) ? fs.readFileSync(baseFile, 'utf8').trim() : null,
    });
  }
  if (post && (p === '/api/messages' || p === '/api/compose')) {
    let v;
    const parts = [];
    if (p === '/api/compose') {
      const type = req.headers['content-type'] || '';
      if (!/^multipart\/form-data\s*;/i.test(type))
        bad(415, '附件派工需要 multipart/form-data');
      const max = 100 * 1024 * 1024 + 160000;
      if (Number(req.headers['content-length']) > max) bad(413, '附件合计过大');
      const raw = await body(req, max);
      let form;
      try {
        form = await new Response(raw, { headers: { 'content-type': type } }).formData();
      } catch {
        bad(400, '附件格式错误');
      }
      const meta = form.getAll('payload'),
        files = form.getAll('files');
      if (
        meta.length !== 1 ||
        typeof meta[0] !== 'string' ||
        Buffer.byteLength(meta[0]) > 100000 ||
        files.length < 1 ||
        files.length > 20
      )
        bad(400, '附件或消息数量无效');
      try {
        v = JSON.parse(meta[0]);
      } catch {
        bad(400, '消息格式错误');
      }
      if (
        files.some(
          (f) =>
            !f ||
            typeof f.arrayBuffer !== 'function' ||
            !f.name ||
            f.size > 25 * 1024 * 1024,
        ) ||
        files.reduce((n, f) => n + f.size, 0) > 100 * 1024 * 1024
      )
        bad(413, '附件超过大小限制');
      for (const f of files)
        parts.push({
          name: field(f.name, 200),
          bytes: Buffer.from(await f.arrayBuffer()),
        });
    } else v = await json(req);
    if (!v || typeof v !== 'object') bad(400, '消息格式错误');
    const tid = thread(v.thread),
      text = field(v.text),
      nonce = field(v.nonce, 100);
    const prior = one(
      'SELECT id FROM messages WHERE author=? AND nonce=?',
      me.name,
      nonce,
    );
    if (prior) return reply(res, prior);
    const match = text.match(/^@([-_\p{L}\p{N}]+)(?:\s+|$)/u);
    const next = text.match(
      /\n\/(then|allow)[ \t]+@([-_\p{L}\p{N}]+)(?:[ \t]+([^\n]+))?\s*$/u,
    );
    const handle = match?.[1].toLowerCase(),
      agent = handle && known(handle) ? handle : null,
      h = next
        ? {
            agent: next[2].toLowerCase(),
            mode: next[1],
            text: next[3] || '复核上一项结果',
          }
        : null;
    if (
      handle &&
      !agent &&
      configuredDisabledAgents().has(handle)
    )
      bad(400, '该智能体已停用，请联系主持人恢复。');
    if (
      handle &&
      !agent &&
      !configuredDisabledAgents().has(handle) &&
      !one(
        "SELECT name FROM persons WHERE name=? AND role IN ('owner','member')",
        match[1],
      )
    )
      bad(400, '找不到所提及的成员或智能体');
    if (h && (!agent || !known(h.agent))) bad(400, '交接需要两个已注册 agent');
    const instruction = agent ? text.slice(match[0].length, next?.index).trim() : '';
    if (agent && !instruction) bad(400, '请写明任务');
    const options = agent
      ? await selectOptions(agent, v.options, me.role === 'owner')
      : {};
    if (options.mode === 'plan' && h)
      bad(400, '计划模式请单独发起，确认计划后再提交交接任务');
    let bundledSource;
    db.exec('BEGIN');
    try {
      const duplicate = one(
        'SELECT id FROM messages WHERE author=? AND nonce=?',
        me.name,
        nonce,
      );
      if (duplicate) {
        db.exec('COMMIT');
        return reply(res, duplicate);
      }
      const parent = validateReply(tid, v.replyTo);
      const id = message(tid, me.name, text, 'chat', nonce);
      linkReply(id, parent);
      const job = agent
        ? queue(tid, agent, me.name, instruction, h, id, null, options)
        : null;
      bundledSource = id;
      for (const f of parts) bundleFile(tid, id, f.name, f.bytes);
      db.exec('COMMIT');
      return reply(res, { id, job });
    } catch (e) {
      try {
        if (bundledSource && parts.length) removeAttachment(bundledSource);
      } finally {
        db.exec('ROLLBACK');
      }
      throw e;
    }
  }
  if (post && p === '/api/files') {
    const tid = thread(url.searchParams.get('thread')),
      name = field(url.searchParams.get('name'), 200);
    const nonce = url.searchParams.get('nonce');
    if (nonce && nonce.length > 128) bad(400, '附件请求编号过长');
    const file = upload(
      me,
      tid,
      name,
      await body(req, 25 * 1024 * 1024),
      url.searchParams.get('replyTo'),
      nonce,
    );
    return reply(res, file);
  }
  if (post && p === '/api/files/delete') {
    const { id } = await json(req);
    for (const task of deleteRoomFile(me, id)) cancel(task);
    return reply(res, { ok: true });
  }
  const media = p.match(/^\/api\/(preview|media)\/([\w-]+)$/);
  if (!post && media) {
    const f = one('SELECT * FROM files WHERE id=?', media[2]);
    if (!f) bad(404, '附件不存在或已撤回');
    return media[1] === 'preview' ? reply(res, preview(f)) : streamMedia(req, res, f);
  }
  if (!post && p.startsWith('/api/files/'))
    return fileResponse(res, one('SELECT * FROM files WHERE id=?', p.slice(11)));
  if (post && ['/api/approve', '/api/cancel'].includes(p)) {
    const t = one('SELECT * FROM tasks WHERE id=?', String((await json(req)).id));
    if (!t) bad(404, '任务不存在');
    if (p.endsWith('/approve')) {
      requireOwner(me);
      if (t.status !== 'approval') bad(409, '任务状态已变更');
      run("UPDATE tasks SET status='queued' WHERE id=?", t.id);
    } else {
      if (me.role !== 'owner' && me.name !== t.owner) bad(403, '仅发起人或主持人可取消');
      cancel(t.id);
    }
    return reply(res, { ok: true });
  }
  bad(404, '接口不存在');
}
http
  .createServer((req, res) =>
    handle(req, res).catch((e) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      reply(
        res,
        { error: e.status ? e.message : '操作失败，请检查服务状态' },
        e.status || 500,
      );
    }),
  )
  .listen(port, '127.0.0.1', () => {
    // A failed second launch must never interrupt the active room. Remote workers can reconnect.
    run(
      `UPDATE tasks SET status='interrupted' WHERE status='running' AND agent IN (${enabledAgentNames(builtinAgents).map(() => '?').join(',')})`,
      ...enabledAgentNames(builtinAgents),
    );
    for (const name of configuredDisabledAgents()) {
      run(
        "UPDATE tasks SET status='interrupted' WHERE status='running' AND agent=?",
        name,
      );
      run(
        "UPDATE tasks SET status='cancelled' WHERE status IN ('queued','approval') AND agent=?",
        name,
      );
    }
    console.log(
      'Project room ' + release.version + ' listening on loopback port ' + port,
    );
  });
setInterval(pump, 500).unref();
