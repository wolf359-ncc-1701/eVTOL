import { once } from 'node:events';
import { db, one, message } from './store.mjs';
import { queue, cancel } from '../runtime/jobs.mjs';
import { subscribeTaskEvents } from './task-events.mjs';

const model = 'project-codex',
  active = new Set(['approval', 'queued', 'running']);
const invalid = (param, message) => {
  throw Object.assign(new Error(message), { status: 400, param });
};
function keys(value, allowed, at = '') {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    invalid(at || null, 'Expected a JSON object.');
  for (const name of Object.keys(value))
    if (!allowed.includes(name))
      invalid(at ? at + '.' + name : name, 'Unsupported parameter.');
}
const string = (x, at) => (typeof x === 'string' ? x : invalid(at, 'Expected a string.'));
function itemText(item, i) {
  const at = 'input[' + i + ']';
  keys(item, ['type', 'role', 'content'], at);
  if ('type' in item && item.type !== 'message')
    invalid(at + '.type', 'Only message items are supported.');
  if (!['user', 'assistant', 'system', 'developer'].includes(item.role))
    invalid(at + '.role', 'Unsupported message role.');
  let text = item.content;
  if (Array.isArray(text)) {
    if (!text.length || text.length > 64)
      invalid(at + '.content', 'Expected 1 to 64 input_text parts.');
    text = text
      .map((p, j) => {
        const key = at + '.content[' + j + ']';
        if (p?.type !== 'input_text')
          invalid(key + '.type', 'Only input_text parts are supported.');
        keys(p, ['type', 'text'], key);
        return string(p.text, key + '.text');
      })
      .join('');
  }
  if (!string(text, at + '.content').trim())
    invalid(at + '.content', 'Message must contain text.');
  return item.role + ' › ' + text;
}
function parse(v) {
  keys(v, [
    'model',
    'input',
    'instructions',
    'stream',
    'store',
    'reasoning',
    'text',
    'tools',
    'tool_choice',
    'parallel_tool_calls',
    'background',
    'include',
  ]);
  if (v.model !== model) invalid('model', 'Expected project-codex.');
  if ('stream' in v && typeof v.stream !== 'boolean')
    invalid('stream', 'Expected a boolean.');
  for (const k of ['store', 'parallel_tool_calls', 'background'])
    if (k in v && v[k] !== false) invalid(k, 'Only false is supported.');
  for (const k of ['tools', 'include'])
    if (k in v && (!Array.isArray(v[k]) || v[k].length))
      invalid(k, 'Only an empty array is supported.');
  if ('tool_choice' in v && !['auto', 'none'].includes(v.tool_choice))
    invalid('tool_choice', 'Only auto or none with no API tools is supported.');
  if ('reasoning' in v) {
    keys(v.reasoning, ['summary'], 'reasoning');
    if ('summary' in v.reasoning && v.reasoning.summary !== 'auto')
      invalid('reasoning.summary', 'Only auto is supported.');
  }
  if ('text' in v) {
    keys(v.text, ['format'], 'text');
    if ('format' in v.text) {
      keys(v.text.format, ['type'], 'text.format');
      if (v.text.format.type !== 'text')
        invalid('text.format.type', 'Only plain text is supported.');
    }
  }
  let input = v.input;
  if (Array.isArray(input)) {
    if (!input.length || input.length > 20)
      invalid('input', 'Expected 1 to 20 messages.');
    input = input.map(itemText).join('\n');
  }
  if (!string(input, 'input').trim()) invalid('input', 'Input must contain text.');
  const instructions =
    'instructions' in v ? string(v.instructions, 'instructions') : null;
  const prompt = (instructions ? 'instructions › ' + instructions + '\n' : '') + input;
  if (Buffer.byteLength(prompt) > 24000)
    invalid('input', 'Input and instructions together must fit 24000 UTF-8 bytes.');
  return {
    prompt,
    instructions,
    stream: v.stream === true,
    summary: v.reasoning?.summary || null,
    choice: v.tool_choice || 'none',
  };
}
function enqueue(owner, prompt) {
  db.exec('SAVEPOINT bridge_submit');
  try {
    const source = message('general', owner, prompt);
    const job = queue('general', 'codex', owner, prompt, null, source);
    db.exec('RELEASE bridge_submit');
    return job;
  } catch (e) {
    db.exec('ROLLBACK TO bridge_submit; RELEASE bridge_submit');
    if (e.message === '任务队列已满')
      throw Object.assign(new Error('The project task queue is full.'), { status: 429 });
    throw e;
  }
}
function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}
const seconds = () => Math.floor(Date.now() / 1000);
const part = (text) => ({ type: 'output_text', text, annotations: [], logprobs: [] });
function output(job, result, summary) {
  const items = [];
  if (summary && result.summary)
    items.push({
      id: 'rs_' + job,
      type: 'reasoning',
      status: 'completed',
      summary: [{ type: 'summary_text', text: result.summary }],
    });
  items.push({
    id: 'msg_' + job,
    type: 'message',
    role: 'assistant',
    status: 'completed',
    content: [part(result.text)],
  });
  return items;
}
function readTerminal(job) {
  const state = one('SELECT status FROM tasks WHERE id=?', job)?.status;
  if (active.has(state)) return null;
  if (state === 'done') {
    const result = one(
      `
      SELECT m.text,s.summary FROM messages m LEFT JOIN room_result_summary s ON s.message=m.id
      WHERE m.author='codex' AND m.thread='general' AND m.kind='result' AND m.nonce=?
    `,
      'job:' + job,
    );
    if (result?.text) return { result };
  }
  const errors = {
    cancelled: 'Room task was cancelled.',
    interrupted: 'Room task was interrupted.',
  };
  return { error: errors[state] || 'Room task did not produce a final answer.' };
}

async function watchTask(res, job, { start, snapshot, finish }) {
  const connection = new AbortController();
  const deadline = new AbortController();
  const timeout = setTimeout(() => deadline.abort(), 420000);
  const watch = subscribeTaskEvents(
    job,
    AbortSignal.any([connection.signal, deadline.signal]),
  );
  function disconnect() {
    connection.abort();
    if (!res.writableEnded) cancel(job);
  }
  res.once('close', disconnect);
  let heartbeat;
  async function write(frame) {
    connection.signal.throwIfAborted();
    if (res.destroyed || res.writableEnded) throw Error('Client disconnected.');
    if (!res.write(frame)) {
      try {
        await once(res, 'drain', {
          signal: AbortSignal.any([connection.signal, AbortSignal.timeout(15000)]),
        });
      } catch (error) {
        if (!res.destroyed) res.destroy();
        throw error;
      }
    }
  }
  try {
    if (res.destroyed) {
      disconnect();
      return;
    }
    if (start) {
      await start(write);
      heartbeat = setInterval(() => {
        if (!res.destroyed && !res.writableEnded && !res.writableNeedDrain) {
          res.write(': keep-alive\n\n');
        }
      }, 15000);
    }
    let terminal = readTerminal(job);
    while (!terminal) {
      const { value, done } = await watch.next();
      if (done) break;
      if (value.type === 'snapshot') await snapshot?.(value, write);
      else terminal = readTerminal(job);
    }
    if (connection.signal.aborted || res.destroyed) return;
    terminal ??= readTerminal(job);
    if (!terminal) {
      cancel(job);
      terminal = { error: 'Room task timed out waiting for approval or completion.' };
    }
    await finish(terminal, write);
  } catch {
    if (connection.signal.aborted || res.destroyed) return;
    cancel(job);
    try {
      await finish({ error: 'Room task could not be read.' }, write);
    } catch {
      res.destroy();
    }
  } finally {
    clearInterval(heartbeat);
    clearTimeout(timeout);
    watch.close();
    res.off('close', disconnect);
  }
}

function streamHeaders(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'X-Accel-Buffering': 'no',
  });
}

const changed = 'Saved answer differs from the preview after a generation restart.';

function previewGate() {
  let revision,
    paused = false;
  return (next, visible, compatible) => {
    if (visible && (revision !== next || !compatible)) paused = true;
    revision = next;
    return !paused;
  };
}

function responseTextItems(job, send) {
  const opened = new Map();
  const current = (type) => opened.get(type)?.text || '';
  async function add(item, freshText) {
    if (!freshText) return;
    let state = opened.get(item.type);
    const reasoning = item.type === 'reasoning';
    if (!state) {
      const output_index = opened.size;
      const ref = { item_id: item.id, output_index };
      const loc = reasoning ? { ...ref, summary_index: 0 } : { ...ref, content_index: 0 };
      state = { ref, loc, text: '' };
      opened.set(item.type, state);
      const blank = reasoning ? { summary: [] } : { content: [] };
      await send('output_item.added', {
        output_index,
        item: { ...item, status: 'in_progress', ...blank },
      });
      if (reasoning) {
        await send('reasoning_summary_part.added', {
          ...loc,
          part: { type: 'summary_text', text: '' },
        });
      } else {
        await send('content_part.added', { ...loc, part: part('') });
      }
    }
    const delta = freshText.slice(state.text.length);
    if (!delta) return;
    state.text = freshText;
    if (reasoning) await send('reasoning_summary_text.delta', { ...state.loc, delta });
    else await send('output_text.delta', { ...state.loc, delta, logprobs: [] });
  }
  return {
    current,
    visible: () => opened.size > 0,
    async update(result, withSummary) {
      for (const item of output(job, result, withSummary)) {
        await add(item, item.type === 'reasoning' ? item.summary[0].text : result.text);
      }
    },
    async complete(result, withSummary) {
      const completed = [];
      for (const item of output(job, result, withSummary)) {
        const reasoning = item.type === 'reasoning';
        await add(item, reasoning ? item.summary[0].text : result.text);
        const { ref, loc } = opened.get(item.type);
        if (reasoning) {
          const part = item.summary[0];
          await send('reasoning_summary_text.done', { ...loc, text: part.text });
          await send('reasoning_summary_part.done', { ...loc, part });
        } else {
          const part = item.content[0];
          await send('output_text.done', { ...loc, text: part.text, logprobs: [] });
          await send('content_part.done', { ...loc, part });
        }
        await send('output_item.done', { output_index: ref.output_index, item });
        completed[ref.output_index] = item;
      }
      return completed;
    },
  };
}

function errorEnvelope(message, status, param = null) {
  return {
    error: {
      message,
      type:
        status === 429
          ? 'rate_limit_error'
          : status >= 500
            ? 'server_error'
            : 'invalid_request_error',
      param,
      code: null,
    },
  };
}

export async function bridgeResponse(req, res, me, readJSON) {
  let spec, job;
  try {
    spec = parse(await readJSON(req));
    if (res.destroyed || req.aborted) return;
    job = enqueue(me.name, spec.prompt);
  } catch (error) {
    if (res.destroyed) return;
    const status = error.status || 500;
    return json(
      res,
      status,
      errorEnvelope(
        status === 500 ? 'Could not submit room task.' : error.message,
        status,
        error.param,
      ),
    );
  }
  const response = {
    id: 'resp_' + job,
    object: 'response',
    created_at: seconds(),
    completed_at: null,
    status: 'in_progress',
    model,
    error: null,
    incomplete_details: null,
    instructions: spec.instructions,
    output: [],
    reasoning: { summary: spec.summary, effort: null },
    parallel_tool_calls: false,
    tools: [],
    tool_choice: spec.choice,
    previous_response_id: null,
    max_output_tokens: null,
    text: { format: { type: 'text' } },
    truncation: 'disabled',
    store: false,
    background: false,
    metadata: {},
    temperature: null,
    top_p: null,
    usage: null,
  };
  let sequence = 0,
    send,
    items;
  const gate = previewGate();
  function compatible(value) {
    return (
      (value.text || '').startsWith(items.current('message')) &&
      (!spec.summary || (value.summary || '').startsWith(items.current('reasoning')))
    );
  }
  return watchTask(res, job, {
    start: spec.stream
      ? async (write) => {
          streamHeaders(res);
          send = (name, value) => {
            const type = 'response.' + name;
            return write(
              'event: ' +
                type +
                '\ndata: ' +
                JSON.stringify({ type, sequence_number: sequence++, ...value }) +
                '\n\n',
            );
          };
          items = responseTextItems(job, send);
          await send('created', { response });
          await send('in_progress', { response });
        }
      : undefined,
    snapshot: spec.stream
      ? async (value) => {
          if (gate(value.revision, items.visible(), compatible(value)))
            await items.update(value, spec.summary);
        }
      : undefined,
    async finish({ result, error }) {
      if (result && spec.stream && !compatible(result)) {
        result = undefined;
        error = changed;
      }
      if (result) {
        response.output = spec.stream
          ? await items.complete(result, spec.summary)
          : output(job, result, spec.summary);
        response.status = 'completed';
        response.completed_at = seconds();
      } else {
        response.status = 'failed';
        response.error = { code: 'server_error', message: error };
      }
      if (spec.stream) {
        await send(response.status, { response });
        res.end();
      } else {
        json(res, 200, response);
      }
    },
  });
}

function chatPrompt(value) {
  if (value?.model !== model || !Array.isArray(value.messages))
    invalid('messages', 'Invalid model or messages.');
  if ('stream' in value && typeof value.stream !== 'boolean')
    invalid('stream', 'Expected a boolean.');
  const prompt = value.messages
    .filter(
      (item) =>
        ['user', 'assistant'].includes(item?.role) && typeof item.content === 'string',
    )
    .slice(-20)
    .map((item) => item.role + ' › ' + item.content)
    .join('\n')
    .slice(-24000)
    .trim();
  if (!prompt) invalid('messages', 'Messages must contain text.');
  return prompt;
}

export async function bridgeChat(req, res, me, readJSON) {
  let job, stream;
  try {
    const value = await readJSON(req);
    const prompt = chatPrompt(value);
    if (res.destroyed || req.aborted) return;
    job = enqueue(me.name, prompt);
    stream = value.stream === true;
  } catch (error) {
    if (res.destroyed) return;
    const status = error.status || 500;
    return json(
      res,
      status,
      errorEnvelope(
        status === 500 ? 'Could not submit room task.' : error.message,
        status,
        error.param,
      ),
    );
  }

  const created = seconds(),
    gate = previewGate();
  let sent = '',
    send;
  const chunk = (delta, finish_reason = null) => ({
    id: job,
    model,
    created,
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason }],
  });
  async function increment(text) {
    const delta = text.slice(sent.length);
    if (delta) await send(chunk({ content: delta }));
    sent = text;
  }
  return watchTask(res, job, {
    start: stream
      ? async (write) => {
          streamHeaders(res);
          send = (packet) => write('data: ' + JSON.stringify(packet) + '\n\n');
          await send(chunk({ role: 'assistant' }));
        }
      : undefined,
    snapshot: stream
      ? async ({ text, revision }) => {
          if (gate(revision, !!sent, text.startsWith(sent))) await increment(text);
        }
      : undefined,
    async finish({ result, error }, write) {
      if (result && stream && !result.text.startsWith(sent)) {
        result = undefined;
        error = changed;
      }
      if (!stream) {
        if (!result) return json(res, 502, errorEnvelope(error, 502));
        return json(res, 200, {
          id: job,
          model,
          created,
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: result.text },
              finish_reason: 'stop',
            },
          ],
        });
      }
      if (result) {
        await increment(result.text);
        await send(chunk({}, 'stop'));
      } else {
        await send(errorEnvelope(error, 502));
      }
      await write('data: [DONE]\n\n');
      res.end();
    },
  });
}
