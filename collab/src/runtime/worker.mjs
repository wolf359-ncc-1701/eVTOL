import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';
import { codexText } from '../providers/codex-text.mjs';
import { profileFor } from './agent-runtime.mjs';
import { runRoomSession } from './room-session.mjs';
import { requestModel, imageMime, pdfMime } from '../providers/provider-response.mjs';
import {
  getCapabilities,
  modelCatalog,
  catalogModel,
  validateOptions,
} from '../providers/capabilities.mjs';

// Only locally configured origins are used. Never follow redirects carrying credentials.
export function safeBase(value) {
  const u = new URL(value);
  if (u.username || u.password || u.search || u.hash)
    throw Error('地址不能包含凭据、查询或片段。');
  if (u.hostname === 'localhost') u.hostname = '127.0.0.1';
  const octets = u.hostname.split('.').map(Number);
  const privatePeer =
    u.hostname === '[::1]' ||
    (octets.length === 4 &&
      (octets[0] === 127 || (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127)) &&
      /^\d+\.\d+\.\d+\.\d+$/.test(u.hostname));
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && privatePeer))
    throw Error('请使用 HTTPS，或本机回环地址、Tailscale 数字 IPv4 地址。');
  return u.href.replace(/\/+$/, '');
}

async function ask(label, { secret = false, signal } = {}) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw Error('需要本机互动终端。');
  const muted = new Writable({
    write(_chunk, _encoding, next) {
      next();
    },
  });
  const rl = createInterface({
    input: process.stdin,
    output: secret ? muted : process.stderr,
    terminal: true,
  });
  const ctl = new AbortController();
  rl.once('SIGINT', () => ctl.abort());
  rl.once('close', () => ctl.abort());
  try {
    if (secret) process.stderr.write(label);
    return (
      await rl.question(secret ? '' : label, {
        signal: signal ? AbortSignal.any([ctl.signal, signal]) : ctl.signal,
      })
    ).trim();
  } finally {
    rl.close();
    if (secret) process.stderr.write('\n');
    muted.destroy();
  }
}

const joinSignal = (signal, ms) => AbortSignal.any([signal, AbortSignal.timeout(ms)]);
const validId = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(s);
const clean = (s) =>
  String(s).replace(
    /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,
    ' ',
  );
const textFile = (name) => /\.(?:txt|md|csv|json|js|ts|py|xml|ya?ml)$/i.test(name);
const small = 64 * 1024;
async function bytes(response, max) {
  if (Number(response.headers.get('content-length')) > max) {
    await response.body?.cancel();
    throw Error('响应超过大小限制。');
  }
  const streams = [];
  let n = 0;
  for await (const b of response.body || []) {
    n += b.length;
    if (n > max) throw Error('响应超过大小限制。');
    streams.push(b);
  }
  return Buffer.concat(streams);
}
async function checked(url, opts, label, max = 512 * 1024) {
  const r = await fetch(url, { ...opts, redirect: 'error' });
  if (!r.ok) {
    await r.body?.cancel();
    const e = Error(label + ' HTTP ' + r.status);
    e.status = r.status;
    throw e;
  }
  return bytes(r, max);
}

export async function work({
  room,
  token,
  mode = 'model',
  base,
  model,
  models = [],
  key,
  wire = 'chat',
  modelImages = false,
  modelPDF = false,
  once = false,
  signal,
  log = console.error,
}) {
  room = safeBase(room);
  if (!['codex', 'model'].includes(mode))
    throw Error('WORKER_MODE 只支持 model 或 codex。');
  if (!token || /[\r\n]/.test(token)) throw Error('缺少有效的执行器令牌。');
  if (mode === 'model') {
    base = safeBase(base);
    if (!model) throw Error('缺少模型名称。');
  }
  if (mode === 'model' && !['chat', 'responses', 'auto'].includes(wire))
    throw Error('WORKER_MODEL_WIRE 只支持 chat、responses 或 auto。');
  if (mode === 'codex' && (!process.stdin.isTTY || !process.stderr.isTTY))
    throw Error('Codex 模式需要本机互动终端逐单确认。');
  const roomCall = async (route, payload, sig) =>
    JSON.parse(
      (
        await checked(
          room + '/api/worker/' + route,
          {
            method: 'POST',
            headers: {
              Authorization: 'Bearer ' + token,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(payload),
            signal: joinSignal(sig, 12_000),
          },
          '聊天室',
          2 * 1024 * 1024,
        )
      ).toString('utf8'),
    );
  let caps,
    capTime = 0;
  async function refresh() {
    if (caps && Date.now() - capTime < 60000) return;
    if (mode === 'codex') caps = await getCapabilities('codex');
    else {
      const rows = await modelCatalog(base, key).catch(() => []);
      const allowed = [model, ...models.filter((id) => rows.some((x) => x.id === id))];
      caps = {
        models: [...new Set(allowed)].slice(0, 32).map((id) => catalogModel(id, rows)),
        plugins: [],
        modes: ['execute', 'plan'],
        canAuto: false,
        outputLimit: true,
      };
    }
    capTime = Date.now();
  }
  const finish = async (id, ok, text, usage, summary, truncated = false) => {
    // Do not retry indefinitely. A repeated finish is idempotent on the server.
    const clipped = Buffer.from(text.slice(0, 64000))
      .subarray(0, 80_000)
      .toString('utf8');
    const packet = {
      id,
      ok,
      text: clipped,
      usage,
      ...(truncated ? { truncated: true } : {}),
      ...(ok && typeof summary === 'string' && summary.trim()
        ? { reasoningSummary: summary.slice(0, 8000) }
        : {}),
    };
    // Include all fields and their JSON escaping in the server's 100 kB request-body budget.
    while (Buffer.byteLength(JSON.stringify(packet)) > 98_000 && packet.text.length > 1)
      packet.text = packet.text.slice(
        0,
        Math.max(1, Math.floor(packet.text.length * 0.8)),
      );
    if (ok && packet.text !== text) packet.truncated = true;
    if (Buffer.byteLength(JSON.stringify(packet)) > 99_000)
      throw Error('结果超过大小限制。');
    for (let i = 0; i < 3; i++)
      try {
        await roomCall('finish', packet, AbortSignal.timeout(12_000));
        return;
      } catch (e) {
        if (e.status === 401 || e.status === 403 || i === 2) throw e;
        await delay(700);
      }
  };
  async function perform(task) {
    if (!validId(task?.id)) throw Error('无效的任务编号。');
    const id = task.id,
      ctl = new AbortController();
    const sig = AbortSignal.any([signal, ctl.signal, AbortSignal.timeout(360_000)]);
    const liveUpdates = task.liveUpdates === 1;
    let state = 'running',
      activePulse,
      timer,
      liveTimer,
      pendingLive,
      sequence = 0;
    const pending = [];
    let action = '';
    function queueLive() {
      if (!liveTimer && !sig.aborted) {
        liveTimer = setTimeout(() => {
          liveTimer = undefined;
          void pulse();
        }, 100);
      }
    }
    function pulse() {
      if (sig.aborted || activePulse) return activePulse;
      clearTimeout(liveTimer);
      liveTimer = undefined;
      const events = pending.splice(0, 12);
      const live = pending.length ? undefined : pendingLive;
      if (live) pendingLive = undefined;
      const seq = liveUpdates && (events.length || live) ? ++sequence : undefined;
      const packet = {
        id,
        ...(action && !liveUpdates ? { action } : {}),
        ...(seq === undefined ? {} : { seq }),
        ...(events.length ? { events } : {}),
        ...(live ? { live } : {}),
      };
      async function send() {
        for (let attempt = 0; ; attempt++) {
          try {
            const result = await roomCall('pulse', packet, joinSignal(sig, 4000));
            if (result.status !== 'running') {
              state = 'cancelled';
              ctl.abort();
              return;
            }
            if (seq !== undefined && result.ack !== seq) throw Error('进度确认不匹配。');
            return;
          } catch (error) {
            if (sig.aborted) return;
            if (
              (!liveUpdates && events.length) ||
              attempt === 2 ||
              [400, 401, 403, 404].includes(error.status)
            ) {
              state = 'unreachable';
              ctl.abort();
              return;
            }
            await delay(200 * (attempt + 1), undefined, { signal: sig }).catch(() => {});
            if (sig.aborted) return;
          }
        }
      }
      activePulse = send().finally(() => {
        activePulse = undefined;
        if (sig.aborted) return;
        if (pending.length) void pulse();
        else if (pendingLive) queueLive();
      });
      return activePulse;
    }
    async function flushPulse() {
      while (!sig.aborted && (activePulse || pending.length || pendingLive))
        await pulse();
    }
    function onPartial({ text, summary }) {
      if (!liveUpdates || sig.aborted) return;
      pendingLive = {
        ...pendingLive,
        ...(typeof text === 'string' ? { text: text.slice(0, 12000) } : {}),
        ...(typeof summary === 'string' ? { summary: summary.slice(0, 2000) } : {}),
      };
      queueLive();
    }
    try {
      await pulse();
      sig.throwIfAborted();
      timer = setInterval(pulse, 5000);
      const legacy = task.runtime === 2 && task.legacyTools === true;
      const artifactTools = task.runtime === 4;
      if (
        !artifactTools &&
        !(task.runtime === 3 && task.options?.mode === 'plan') &&
        !legacy
      )
        throw Error('协作室未启用可用的执行器协议。');
      const options = validateOptions(task.options || {}, caps);
      if (typeof task.instruction !== 'string' || task.instruction.length > 24000)
        throw Error('无效的任务内容。');
      const history = (Array.isArray(task.history) ? task.history : [])
        .slice(-50)
        .map((x) => [String(x.author).slice(0, 100), String(x.text).slice(0, 4000)]);
      const listed = Array.isArray(task.files) ? task.files : [];
      const files = (
        listed.some((x) => x?.selected === true)
          ? listed.filter((x) => x?.selected === true)
          : listed
      )
        .slice(0, 50)
        .filter(
          (x) =>
            x &&
            validId(x.id) &&
            Number.isSafeInteger(x.size) &&
            x.size >= 0 &&
            typeof x.name === 'string',
        )
        .map((x) => ({
          id: x.id,
          name: x.name.slice(0, 200),
          size: x.size,
          selected: x.selected === true,
        }));
      const attachmentContext =
        typeof task.attachmentContext === 'string'
          ? task.attachmentContext.slice(0, 32000)
          : '';
      if (mode === 'codex') {
        const code = randomBytes(3).toString('hex');
        // Quote control characters so remote text cannot simulate terminal prompts.
        log(
          '\n待批准的 Codex 任务 ' +
            id +
            '\n执行设置 ' +
            clean(JSON.stringify(options)) +
            '\n任务全文 ' +
            clean(JSON.stringify(task.instruction)) +
            '\n随附聊天 ' +
            clean(JSON.stringify(history)) +
            '\n附件清单 ' +
            clean(JSON.stringify(files.map((x) => [x.name, x.size]))) +
            (attachmentContext
              ? '\n附件摘录 ' + clean(JSON.stringify(attachmentContext))
              : '') +
            (task.workspaceContext
              ? '\n本任务还可以只读查阅该讨论的工作区资料。初始目录与摘录 ' +
                clean(JSON.stringify(String(task.workspaceContext).slice(0, 24000)))
              : ''),
        );
        if (
          (await ask(
            '仅在信任发起人、上下文和附件时，输入 RUN ' +
              code +
              ' 后回车（其他输入拒绝）> ',
            { signal: sig },
          )) !==
          'RUN ' + code
        )
          throw Error('执行器主人拒绝了本次任务。');
      }
      let total = 0,
        count = 0,
        imageBytes = 0,
        pdfBytes = 0;
      if (files.length) action = '正在读取指定附件';
      const manifest = [],
        images = [],
        documents = [];
      for (const f of files) {
        sig.throwIfAborted();
        const entry = { name: f.name, size: f.size };
        manifest.push(entry);
        if (mode === 'codex') {
          entry.omitted = '请使用本讨论的附件摘录和只读工作区接口。';
          continue;
        }
        const isImage =
          mode === 'model' && f.selected && /\.(?:png|jpe?g|webp|gif)$/i.test(f.name);
        const isPDF = mode === 'model' && f.selected && /\.pdf$/i.test(f.name);
        if (isImage) {
          if (
            !modelImages ||
            images.length >= 3 ||
            imageBytes + f.size > 6 * 1024 * 1024 ||
            count >= 8
          ) {
            entry.omitted = modelImages
              ? '图片数量或大小超过执行器限制。'
              : '执行器未启用图片输入，未发送图片。';
            continue;
          }
        } else if (isPDF) {
          if (
            !modelPDF ||
            documents.length >= 2 ||
            pdfBytes + f.size > 6 * 1024 * 1024 ||
            count >= 8
          ) {
            entry.omitted = modelPDF
              ? 'PDF 数量或总量超过限制，请参考已有摘录。'
              : '未启用 PDF 原件输入，请参考已有摘录。';
            continue;
          }
        } else if (
          count >= 8 ||
          f.size > small ||
          total + f.size > 4 * small ||
          !textFile(f.name)
        ) {
          entry.omitted = '未读取原件，请参考所附摘录（如有）。';
          continue;
        }
        const buf = await checked(
          room + '/api/worker/files/' + id + '/' + f.id,
          {
            headers: { Authorization: 'Bearer ' + token },
            signal: joinSignal(sig, 30_000),
          },
          '附件',
          f.size,
        );
        if (buf.length !== f.size) throw Error('附件大小不符。');
        count++;
        if (isImage) {
          imageBytes += buf.length;
          const mime = imageMime(buf);
          if (!mime) {
            entry.omitted = '图片类型不受支持。';
            continue;
          }
          images.push({ mime, data: buf.toString('base64') });
          entry.imageNumber = images.length;
          continue;
        }
        if (isPDF) {
          pdfBytes += buf.length;
          const mime = pdfMime(buf);
          if (!mime) {
            entry.omitted = '文件头不是 PDF，已跳过原件。';
            continue;
          }
          documents.push({ name: f.name, mime, data: buf.toString('base64') });
          entry.documentNumber = documents.length;
          continue;
        }
        total += buf.length;
        entry.text = buf.toString('utf8');
      }
      let usage,
        summary,
        truncated = false;
      const overview = String(task.workspaceContext || '').slice(0, 24000);
      const scope = { overview };
      for (const op of ['read', 'list', 'search', 'check'])
        scope[op] = async (key, { offset = 0, callId } = {}) =>
          (await roomCall('workspace', { id, op, key, offset, callId }, sig)).text;
      const onUsage = (u) => {
          usage = u;
        },
        onSummary = (s) => {
          summary = s;
        },
        profile = profileFor(String(task.agent || '远程执行器'), {
          remote: true,
          native: mode === 'codex',
          model: options.model || model,
          mode: options.mode,
        });
      const emit = (e) => {
        if (!['model.start', 'commentary'].includes(e.type) || sig.aborted) return;
        if (e.type === 'model.start') {
          pendingLive = undefined;
          summary = undefined;
          if (pending.length >= 48) {
            const commentary = pending.findIndex((event) => event.type === 'commentary');
            if (commentary >= 0) pending.splice(commentary, 1);
          }
        }
        if (pending.length >= 48) return;
        pending.push({ type: e.type, label: e.label?.slice(0, 160) });
        void pulse();
      };
      const ctx = {
        history: history.map(([author, text]) => ({ author, text })),
        files: manifest,
        attachmentContext,
        instruction: task.instruction,
      };
      action = mode === 'codex' ? '正在运行远程 Codex' : '正在请求模型';
      const formats = Array.isArray(task.formats)
        ? task.formats.filter((s) => ['md', 'docx'].includes(s))
        : [];
      const codex = ({ prompt, phase, executor }) =>
        codexText({
          prompt,
          phase,
          executor,
          options,
          signal: sig,
          onEvent: (e) => {
            log(e.message);
            emit(e.entry || { type: e.type, label: e.message });
          },
          onUsage,
          onSummary,
          onPartial: liveUpdates ? onPartial : undefined,
        });
      const provider = (request) =>
        requestModel({
          base,
          key,
          wire,
          model: profile.model + (options.effort ? '-' + options.effort : ''),
          ...request,
          images,
          documents,
          signal: sig,
          instructions:
            options.mode === 'plan'
              ? 'Only draft a plan. Do not execute the task or take external actions.'
              : undefined,
          contextWindow: options.contextWindow,
          maxOutputTokens: options.maxOutputTokens ?? (formats.length ? 16384 : 4096),
          onUsage,
          onSummary,
          stream: liveUpdates,
          onPartial: liveUpdates ? onPartial : undefined,
          onTruncated: () => {
            truncated = true;
          },
        });
      const answer = await runRoomSession({
        profile,
        ctx,
        scope,
        signal: sig,
        emit,
        formats,
        legacy,
        createArtifact:
          artifactTools && options.mode !== 'plan'
            ? ({ filename, format, content }, callId) =>
                roomCall('artifact', { id, callId, filename, format, content }, sig)
            : undefined,
        generate: (turn) => provider({ turn }),
        generateCodex: mode === 'codex' ? codex : undefined,
        generateLegacy:
          mode === 'codex'
            ? (prompt, phase) => codex({ prompt, phase })
            : (prompt) => provider({ prompt }),
      });
      await flushPulse();
      sig.throwIfAborted();
      await finish(id, true, answer, usage, summary, truncated);
      log('任务已回传 ' + id);
    } catch (e) {
      await flushPulse();
      if (state === 'cancelled') log('聊天室已取消任务 ' + id);
      else {
        const safe = [
          '执行器主人拒绝了本次任务。',
          '协作室未启用可用的执行器协议。',
        ].includes(e.message)
          ? e.message
          : signal.aborted
            ? '远端执行器已停止。'
            : state === 'unreachable'
              ? '执行器心跳中断。'
              : sig.aborted
                ? '远端任务已超时。'
                : e.status
                  ? '远端服务返回 HTTP ' + e.status
                  : '远端任务失败，请朋友检查本机配置。';
        log(safe);
        await finish(id, false, safe);
      }
    } finally {
      if (timer) clearInterval(timer);
      clearTimeout(liveTimer);
      ctl.abort();
    }
  }
  while (!signal.aborted) {
    try {
      await refresh();
      const { task } = await roomCall(
        'claim',
        {
          capabilities: caps,
          roomReader: 1,
          runtime: 4,
          nativeTools: true,
          artifactTools: true,
          liveUpdates: 1,
          adapter: mode,
        },
        signal,
      );
      if (task) await perform(task);
    } catch (e) {
      if (signal.aborted) break;
      if (once || e.status === 401 || e.status === 403) throw e;
      log('暂时无法领取或交回任务，稍后重试。');
    }
    if (once) break;
    try {
      await delay(2000, undefined, { signal });
    } catch {
      break;
    }
  }
}

export async function runWorkerCli() {
  const env = process.env,
    ctl = new AbortController();
  const stop = () => ctl.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const mode = env.WORKER_MODE || 'model';
    const room = safeBase(env.WORKER_ROOM || (await ask('项目大厅地址 > ')));
    const token =
      env.WORKER_TOKEN || (await ask('执行器邀请令牌（隐藏输入）> ', { secret: true }));
    const base =
      mode === 'model'
        ? safeBase(env.WORKER_MODEL_BASE || (await ask('模型 API 地址 > ')))
        : undefined;
    const model =
      mode === 'model' ? env.WORKER_MODEL || (await ask('模型名称 > ')) : undefined;
    const key =
      mode === 'model'
        ? (env.WORKER_MODEL_KEY ??
          (await ask('模型密钥（隐藏输入，本机无鉴权服务可直接回车）> ', {
            secret: true,
          })))
        : undefined;
    console.error('执行器已启动。按 Ctrl+C 停止。');
    const models = (env.WORKER_MODELS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    await work({
      room,
      token,
      mode,
      base,
      model,
      models,
      key,
      wire: env.WORKER_MODEL_WIRE || 'chat',
      modelImages: env.WORKER_MODEL_IMAGES === '1',
      modelPDF: env.WORKER_MODEL_PDF === '1',
      signal: ctl.signal,
      once: process.argv.includes('--once'),
    });
  } catch (e) {
    if (!ctl.signal.aborted) {
      console.error(e.status ? '服务返回 HTTP ' + e.status : clean(e.message));
      process.exitCode = 1;
    }
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}
