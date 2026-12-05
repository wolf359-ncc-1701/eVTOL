// Keep provider payloads and errors out of room logs. Only the explicit public fields below may cross this boundary.
import { publicAnswer } from './public-answer.mjs';
import {
  collectChatCallDeltas,
  completeChatCallDeltas,
  invalidNativeCall,
  nativeChatItem,
  nativeTurnBody,
  nativeWireFormats,
  normalizeNativeCalls,
} from './provider-turn.mjs';
const maxBytes = 1024 * 1024,
  maxSummary = 8000,
  maxPreview = 64000;
const string = (v) => (typeof v === 'string' ? v : '');
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const list = (v) => (Array.isArray(v) ? v : []);
const invalid = () => Error('模型返回的响应格式无效。');
const interruptedMessage = '模型响应传输中断，未收到完整的结束信息。';
const interrupted = () => Error(interruptedMessage);
class BodyReadInterruption extends Error {
  constructor() {
    super(interruptedMessage);
  }
}
class UnfinishedEvent extends BodyReadInterruption {}
export class ProviderStreamInterruption extends Error {
  constructor(wire, partialText, reason = 'transport') {
    super(interruptedMessage);
    this.name = 'ProviderStreamInterruption';
    this.wire = wire;
    this.reason = reason;
    this.partialText = partialText.slice(0, maxPreview);
  }
}
export const isProviderStreamInterruption = (error) =>
  error instanceof ProviderStreamInterruption;
class EmptyOutputLimit extends Error {
  constructor() {
    super('模型已达到输出上限，未返回可显示的正文。');
  }
}
export const isEmptyOutputLimit = (error) => error instanceof EmptyOutputLimit;
const filtered = () => Error('模型因内容过滤停止输出。');
const toolCall = () => Error('模型请求调用工具，此接口无法执行该调用。');
const tooLarge = () => Error('模型响应超过大小限制。');
const finalMessage = (m) =>
  m?.type === 'message' &&
  m.role === 'assistant' &&
  (m.phase == null || m.phase === 'final_answer');
const safeJSON = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    throw invalid();
  }
};
function finalText(raw, truncated = false) {
  const text = publicAnswer(raw);
  if (!text.trim()) {
    if (truncated) throw new EmptyOutputLimit();
    throw Error('模型未返回可显示的正文。');
  }
  return truncated
    ? '【回复已截断】模型已达到输出上限，以下是已生成的部分。\n\n' + text
    : text;
}
function chatFinish(reason, turn) {
  if (reason === 'stop' || reason === 'length') return reason;
  if (turn && reason === 'tool_calls') return reason;
  if (reason === 'content_filter') throw filtered();
  if (reason === 'tool_calls' || reason === 'function_call') throw toolCall();
  throw invalid();
}

function usage(u, model, wire) {
  if (!u) return;
  const input = wire === 'responses' ? u.input_tokens : u.prompt_tokens,
    output = wire === 'responses' ? u.output_tokens : u.completion_tokens;
  if (!count(input) || !count(output)) return;
  const cache = (wire === 'responses' ? u.input_tokens_details : u.prompt_tokens_details)
    ?.cached_tokens;
  return {
    ...(typeof model === 'string' && /^[\w][\w./:@+-]{0,127}$/.test(model)
      ? { model }
      : {}),
    inputTokens: input,
    outputTokens: output,
    contextTokens: input,
    cachedTokens: count(cache) ? cache : 0,
  };
}

export function parseCompletedResponse(r) {
  if (r?.status !== 'completed') throw invalid();
  return parseResponse(r);
}
function parseResponse(r, turn) {
  if (!r || r.error || !Array.isArray(r.output)) throw invalid();
  if (r.status === 'incomplete' && r.incomplete_details?.reason === 'content_filter')
    throw filtered();
  const truncated =
    r.status === 'incomplete' && r.incomplete_details?.reason === 'max_output_tokens';
  if (!truncated && (r.status !== 'completed' || r.incomplete_details != null))
    throw invalid();
  const messages = [],
    summaries = [];
  for (const item of r.output) {
    if (
      item?.status != null &&
      item.status !== 'completed' &&
      !(truncated && item.status === 'incomplete')
    )
      continue;
    if (item?.type === 'reasoning') {
      for (const part of list(item.summary))
        if (part?.type === 'summary_text' && string(part.text).trim())
          summaries.push(part.text);
    } else if (finalMessage(item)) {
      const text = list(item.content)
        .map((p) =>
          p?.type === 'output_text'
            ? string(p.text)
            : p?.type === 'refusal'
              ? string(p.refusal)
              : '',
        )
        .join('');
      if (text) messages.push(publicAnswer(text));
    }
  }
  const callItems = r.output.filter((item) => item?.type === 'function_call');
  let calls = [];
  if (turn && callItems.length) {
    if (truncated) throw invalidNativeCall();
    calls = normalizeNativeCalls(callItems, 'responses', turn);
  }
  if (!turn && !messages.join('').trim() && callItems.length) throw toolCall();
  return {
    text: calls.length
      ? publicAnswer(messages.join('\n'))
      : finalText(messages.join('\n'), truncated),
    ...(turn ? { calls, items: r.output } : {}),
    ...(truncated ? { truncated: true } : {}),
    summary: summaries.join('\n\n').slice(0, maxSummary),
    usage: usage(r.usage, r.model, 'responses'),
  };
}
function parseChat(r, turn) {
  const choice = r?.choices?.[0],
    m = choice?.message;
  if (!r || r.error || m?.role !== 'assistant') throw invalid();
  const reason = chatFinish(choice.finish_reason, turn);
  if (turn) {
    if (m.function_call != null) throw invalidNativeCall();
    return nativeChatResult(m, reason, r.usage, r.model, turn);
  }
  if (
    reason === 'length' &&
    (m.tool_calls != null || m.function_call != null) &&
    !publicAnswer(string(m.content) + string(m.refusal)).trim()
  )
    throw toolCall();
  return chatResult(string(m.content) + string(m.refusal), reason, r.usage, r.model);
}
function nativeChatResult(message, reason, u, model, turn) {
  const items = [nativeChatItem(message)];
  const hasCalls =
    message.tool_calls != null &&
    (!Array.isArray(message.tool_calls) || message.tool_calls.length > 0);
  if (reason === 'tool_calls') {
    const calls = normalizeNativeCalls(message.tool_calls, 'chat', turn);
    return {
      text: publicAnswer(string(message.content) + string(message.refusal)),
      calls,
      items,
      summary: '',
      usage: usage(u, model, 'chat'),
    };
  }
  if (hasCalls) throw invalidNativeCall();
  return {
    ...chatResult(string(message.content) + string(message.refusal), reason, u, model),
    calls: [],
    items,
  };
}
function chatResult(raw, reason, u, model) {
  const truncated = reason === 'length';
  return {
    text: finalText(raw, truncated),
    truncated,
    summary: '',
    usage: usage(u, model, 'chat'),
  };
}

async function* chunks(r, limit) {
  if (Number(r.headers.get('content-length')) > limit) {
    await r.body?.cancel();
    throw tooLarge();
  }
  if (!r.body) return;
  const reader = r.body.getReader();
  let n = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read().catch((error) => {
        if (error?.name === 'AbortError')
          throw new DOMException('模型请求已取消。', 'AbortError');
        throw new BodyReadInterruption();
      });
      if (done) return;
      if ((n += value.length) > limit) throw tooLarge();
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
async function read(r, limit) {
  const parts = [];
  for await (const chunk of chunks(r, limit)) parts.push(chunk);
  return Buffer.concat(parts).toString('utf8');
}

// Dispatch only terminated SSE frames. Splits in the middle of a CRLF or a UTF-8 character are valid.
async function* events(r) {
  const decoder = new TextDecoder();
  let pending = '',
    data = [],
    name = '',
    swallowLF = false;
  for await (const chunk of chunks(r, maxBytes)) {
    const s = decoder.decode(chunk, { stream: true });
    let start = 0;
    for (let i = 0; i < s.length; i++) {
      if (swallowLF) {
        swallowLF = false;
        if (s[i] === '\n') {
          start = i + 1;
          continue;
        }
      }
      if (s[i] !== '\n' && s[i] !== '\r') continue;
      const line = pending + s.slice(start, i);
      pending = '';
      start = i + 1;
      swallowLF = s[i] === '\r';
      if (!line) {
        if (data.length) yield { name, data: data.join('\n') };
        data = [];
        name = '';
        continue;
      }
      if (line.startsWith(':')) continue;
      const split = line.indexOf(':'),
        field = split < 0 ? line : line.slice(0, split),
        value = split < 0 ? '' : line.slice(split + 1).replace(/^ /, '');
      if (field === 'event') name = value;
      else if (field === 'data') data.push(value);
    }
    pending += s.slice(start);
  }
  if (pending || decoder.decode() || data.length || name) throw new UnfinishedEvent();
}

function createPreviewPublisher(onPartial) {
  let lastTime = 0,
    hadText = false,
    hadSummary = false;
  return (text, summary) => {
    if (!onPartial || (!text && !summary)) return;
    const now = Date.now();
    const firstVisibleField =
      (!hadText && Boolean(text)) || (!hadSummary && Boolean(summary));
    if (now - lastTime < 100 && !firstVisibleField) return;
    text = publicAnswer(text, true);
    if (!text && !summary) return;
    hadText = !!text;
    hadSummary = !!summary;
    lastTime = now;
    onPartial({ text: text.slice(0, maxPreview), summary: summary.slice(0, maxSummary) });
  };
}
async function streamResult(r, wire, onPartial, signal, turn) {
  const preview = createPreviewPublisher(onPartial),
    kinds = new Map();
  const chatCalls = new Map();
  const responseCalls = new Map();
  let text = '',
    summary = '',
    finish,
    u,
    model;
  let hasToolCall = false;
  function finishChat() {
    if (!turn) return chatResult(text, finish, u, model);
    const tool_calls = completeChatCallDeltas(chatCalls);
    return nativeChatResult({ content: text, tool_calls }, finish, u, model, turn);
  }
  const publicText = () =>
    wire === 'chat'
      ? publicAnswer(text, true)
      : [...kinds.values()]
          .map((item) => publicAnswer(item.text, true))
          .filter(Boolean)
          .join('\n');
  try {
    for await (const frame of events(r)) {
      if (frame.name === 'error') throw invalid();
      if (frame.data === '[DONE]') {
        if (wire !== 'chat') throw interrupted();
        if (!finish)
          throw new ProviderStreamInterruption(
            wire,
            publicText(),
            'missing_finish_reason',
          );
        return finishChat();
      }
      const obj = safeJSON(frame.data);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj) || obj.error)
        throw invalid();
      if (wire === 'responses') {
        const type = obj.type || frame.name;
        if (typeof type !== 'string' || !type) throw invalid();
        if (frame.name && obj.type && frame.name !== obj.type) throw invalid();
        if (type === 'response.completed' || type === 'response.incomplete') {
          if (type !== 'response.' + obj.response?.status) throw invalid();
          if (turn && hasToolCall) {
            const output = obj.response.output;
            if (
              !Array.isArray(output) ||
              !output.some((item) => item?.type === 'function_call')
            ) {
              throw invalidNativeCall();
            }
            for (const [index, id] of responseCalls) {
              if (
                output[index]?.type !== 'function_call' ||
                (id != null && output[index].id !== id)
              ) {
                throw invalidNativeCall();
              }
            }
          }
          try {
            return parseResponse(obj.response, turn);
          } catch (error) {
            if (isEmptyOutputLimit(error)) {
              if (hasToolCall) throw toolCall();
              if (publicText().trim()) throw Error(error.message);
            }
            throw error;
          }
        }
        if (
          [
            'error',
            'response.failed',
            'response.cancelled',
            'response.canceled',
          ].includes(type)
        )
          throw Error('模型服务报告生成失败或已取消。');
        if (
          type === 'response.function_call_arguments.delta' ||
          type === 'response.function_call_arguments.done'
        ) {
          hasToolCall = true;
          if (turn && count(obj.output_index) && !responseCalls.has(obj.output_index)) {
            responseCalls.set(obj.output_index, obj.item_id);
          }
        }
        if (!count(obj.output_index)) continue;
        if (type === 'response.output_item.added') {
          if (kinds.has(obj.output_index)) throw invalid();
          if (obj.item?.type === 'function_call') {
            hasToolCall = true;
            if (turn) responseCalls.set(obj.output_index, obj.item.id);
          }
          kinds.set(obj.output_index, {
            id: obj.item?.id,
            kind: finalMessage(obj.item)
              ? 'message'
              : obj.item?.type === 'reasoning'
                ? 'reasoning'
                : 'other',
          });
        } else {
          const item = kinds.get(obj.output_index);
          if (
            !item ||
            (obj.item_id != null && obj.item_id !== item.id) ||
            typeof obj.delta !== 'string' ||
            !obj.delta
          )
            continue;
          if (
            item.kind === 'message' &&
            ['response.output_text.delta', 'response.refusal.delta'].includes(type)
          )
            item.text = (item.text || '') + obj.delta;
          else if (
            item.kind === 'reasoning' &&
            type === 'response.reasoning_summary_text.delta'
          )
            summary = (summary + obj.delta).slice(0, maxSummary);
          else continue;
          if (onPartial) preview(publicText(), summary);
        }
      } else {
        if (obj.usage) u = obj.usage;
        if (obj.model) model = obj.model;
        if (!Array.isArray(obj.choices)) throw invalid();
        for (const c of obj.choices) {
          if (!c || !count(c.index)) throw invalid();
          if (c.index !== 0) continue;
          if (finish || (c.delta?.role != null && c.delta.role !== 'assistant'))
            throw invalid();
          if (c.finish_reason != null) finish = chatFinish(c.finish_reason, turn);
          if (c.delta?.function_call != null) throw toolCall();
          if (c.delta?.tool_calls != null) {
            if (!turn) throw toolCall();
            collectChatCallDeltas(chatCalls, c.delta.tool_calls);
          }
          if (
            c.delta != null &&
            (typeof c.delta !== 'object' ||
              Array.isArray(c.delta) ||
              [c.delta.content, c.delta.refusal].some(
                (value) => value != null && typeof value !== 'string',
              ))
          )
            throw invalid();
          const part = string(c.delta?.content) + string(c.delta?.refusal);
          if (part) {
            text += part;
            preview(text, '');
          }
        }
      }
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (!(error instanceof BodyReadInterruption)) throw error;
    if (finish && error instanceof UnfinishedEvent) throw interrupted();
  }
  signal?.throwIfAborted();
  if (wire === 'chat' && finish && !(turn && (chatCalls.size || finish === 'tool_calls')))
    return finishChat();
  if (hasToolCall && !turn) throw toolCall();
  throw new ProviderStreamInterruption(wire, publicText());
}

// A missing model, parameter rejection, timeout, 429 or 5xx must never repeat a potentially billable task.
function unsupported(status, raw, pathname) {
  if (status === 405) return true;
  if (![400, 404, 501].includes(status)) return false;
  const body = raw.trim();
  if (status === 404 && body === 'Cannot POST ' + pathname) return true;
  let e;
  try {
    e = JSON.parse(body)?.error;
  } catch {
    return false;
  }
  return (
    [
      'unsupported_endpoint',
      'endpoint_not_found',
      'route_not_found',
      'unknown_endpoint',
    ].includes(e?.code) ||
    /^(?:unknown|unsupported|unrecognized) (?:endpoint|route)(?:\s*:\s*(?:POST\s+)?['"]?\/?v1\/responses['"]?)?[.!]?$/i.test(
      string(e?.message),
    )
  );
}
export function imageMime(buf) {
  if (buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return 'image/png';
  if (buf[0] === 255 && buf[1] === 216 && buf[2] === 255) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(buf.toString('latin1', 0, 6))) return 'image/gif';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP')
    return 'image/webp';
}
function modelFiles(items, max, mimeOf) {
  const bad = () => Error('模型附件格式无效或超过限制。');
  if (!Array.isArray(items) || items.length > max) throw bad();
  let bytesLeft = 6 * 1024 * 1024;
  return items.map((item) => {
    if (
      !item ||
      typeof item.data !== 'string' ||
      !item.data ||
      item.data.length > 4 * Math.ceil(bytesLeft / 3)
    )
      throw bad();
    const b = Buffer.from(item.data, 'base64');
    if (
      b.length > bytesLeft ||
      b.toString('base64') !== item.data ||
      !item.mime ||
      mimeOf(b) !== item.mime
    )
      throw bad();
    bytesLeft -= b.length;
    return 'data:' + item.mime + ';base64,' + item.data;
  });
}
export const pdfMime = (b) =>
  b.toString('latin1', 0, 5) === '%PDF-' ? 'application/pdf' : undefined;
function pdfName(name) {
  const basename = string(name)
    .split(/[/\\]/)
    .at(-1)
    .replace(/[^\p{L}\p{N} ._-]/gu, '_')
    .trim()
    .replace(/\.pdf$/i, '')
    .slice(0, 120);
  return (basename || 'document') + '.pdf';
}
export async function requestModel({
  base,
  key,
  model,
  prompt,
  signal,
  wire = 'chat',
  instructions,
  onUsage,
  onSummary,
  onPartial,
  onTruncated,
  contextWindow,
  maxOutputTokens = 4096,
  stream = false,
  images = [],
  documents = [],
  turn,
}) {
  if (!['chat', 'responses', 'auto'].includes(wire))
    throw Error('模型接口格式只支持 chat、responses 或 auto。');
  if (
    !Number.isSafeInteger(maxOutputTokens) ||
    maxOutputTokens < 1 ||
    maxOutputTokens > 32768
  )
    throw Error('模型输出额度配置无效。');
  const prefix = base.replace(/\/+$/, '').replace(/\/v1$/, '') + '/v1';
  const urls = modelFiles(images, 3, imageMime);
  const docs = modelFiles(documents, 2, pdfMime).map((file_data, i) => ({
    filename: pdfName(documents[i].name),
    file_data,
  }));
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = 'Bearer ' + key;
  const formats = nativeWireFormats(wire, turn);
  for (const format of formats) {
    signal?.throwIfAborted();
    const url = prefix + (format === 'responses' ? '/responses' : '/chat/completions');
    const parts =
      urls.length || docs.length
        ? [
            { type: format === 'responses' ? 'input_text' : 'text', text: prompt },
            ...urls.map((url) =>
              format === 'responses'
                ? { type: 'input_image', image_url: url, detail: 'auto' }
                : { type: 'image_url', image_url: { url } },
            ),
            ...docs.map((file) =>
              format === 'responses'
                ? { type: 'input_file', ...file }
                : { type: 'file', file },
            ),
          ]
        : null;
    const body =
      format === 'responses'
        ? {
            model,
            input: parts ? [{ role: 'user', content: parts }] : prompt,
            max_output_tokens: maxOutputTokens,
            store: false,
            ...(instructions ? { instructions } : {}),
            ...(onSummary ? { reasoning: { summary: 'auto' } } : {}),
          }
        : {
            model,
            messages: [
              ...(instructions ? [{ role: 'system', content: instructions }] : []),
              { role: 'user', content: parts || prompt },
            ],
            max_tokens: maxOutputTokens,
          };
    if (turn) Object.assign(body, nativeTurnBody(turn, format, parts, instructions));
    if (stream) {
      body.stream = true;
      if (format === 'chat') body.stream_options = { include_usage: true };
    }
    const r = await fetch(url, {
      method: 'POST',
      headers,
      redirect: 'error',
      signal,
      body: JSON.stringify(body),
    });
    if (!r.ok) {
      if (
        formats.length > 1 &&
        format === 'responses' &&
        [400, 404, 405, 501].includes(r.status)
      ) {
        const raw = await read(r, 8192);
        if (unsupported(r.status, raw, new URL(url).pathname)) continue;
      } else await r.body?.cancel();
      throw Object.assign(Error('模型接口返回 HTTP ' + r.status), { status: r.status });
    }
    let result;
    try {
      result = /^text\/event-stream(?:\s*;|$)/i.test(r.headers.get('content-type') || '')
        ? await streamResult(r, format, onPartial, signal, turn)
        : (format === 'responses' ? parseResponse : parseChat)(
            safeJSON(await read(r, maxBytes)),
            turn,
          );
    } catch (error) {
      signal?.throwIfAborted();
      if (isEmptyOutputLimit(error)) error.wire = format;
      if (error instanceof BodyReadInterruption)
        throw Object.assign(interrupted(), { code: 'PROVIDER_BODY_READ_INTERRUPTED' });
      throw error;
    }
    signal?.throwIfAborted();
    if (result.truncated) onTruncated?.();
    if (result.usage)
      onUsage?.({
        ...result.usage,
        model: result.usage.model || model,
        ...(count(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
      });
    if (result.summary) onSummary?.(result.summary);
    return turn
      ? { text: result.text, calls: result.calls, items: result.items }
      : result.text;
  }
}
