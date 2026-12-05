import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import {
  requestModel,
  parseCompletedResponse,
  ProviderStreamInterruption,
  isProviderStreamInterruption,
} from '../src/providers/provider-response.mjs';
import { work } from '../src/runtime/worker.mjs';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const args = {
  model: 'test-model',
  prompt: 'request',
  base: 'https://mock.invalid/prefix/v1/',
};
const msg = (text, phase) => ({
  type: 'message',
  status: 'completed',
  role: 'assistant',
  phase,
  content: [{ type: 'output_text', text }],
});
const response = {
  status: 'completed',
  model: args.model,
  usage: {
    input_tokens: 20,
    output_tokens: 8,
    input_tokens_details: { cached_tokens: 4 },
  },
  output: [
    msg('secret-commentary', 'commentary'),
    { ...msg('secret-user'), role: 'user' },
    {
      type: 'reasoning',
      encrypted_content: 'secret-cipher',
      content: [{ type: 'reasoning_text', text: 'secret-trace' }],
      summary: [
        { type: 'summary_text', text: 'public summary' },
        { type: 'reasoning_text', text: 'secret-content' },
      ],
    },
    { type: 'function_call', arguments: 'secret-call' },
    msg('answer', 'final_answer'),
  ],
};
const chat = {
  choices: [
    {
      index: 0,
      finish_reason: 'stop',
      message: {
        role: 'assistant',
        content: 'old answer',
        reasoning_content: 'secret-chat',
      },
    },
  ],
};
const json = (value, status = 200) => Response.json(value, { status });
const calls = (t, ...responses) => {
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    sent.push({ url, opts, body: JSON.parse(opts.body) });
    if (!responses.length) throw Error('unexpected retry');
    return responses.shift();
  });
  return sent;
};
const stream = (...objects) =>
  new Response(
    objects
      .map((o) => 'data: ' + (typeof o === 'string' ? o : JSON.stringify(o)) + '\r\n\r\n')
      .join(''),
    { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } },
  );
test('Responses sends a single user request and exposes only assistant final content and public summary', async (t) => {
  const sent = calls(t, json(response));
  let summary, usage;
  assert.equal(
    await requestModel({
      ...args,
      wire: 'responses',
      key: 'local-key',
      instructions: 'only plan',
      onUsage: (v) => (usage = v),
      onSummary: (v) => (summary = v),
    }),
    'answer',
  );
  assert.equal(summary, 'public summary');
  assert.deepEqual(usage, {
    model: 'test-model',
    inputTokens: 20,
    outputTokens: 8,
    contextTokens: 20,
    cachedTokens: 4,
  });
  assert.equal(sent[0].url, 'https://mock.invalid/prefix/v1/responses');
  assert.equal(sent[0].opts.redirect, 'error');
  assert.deepEqual(sent[0].body, {
    model: 'test-model',
    input: 'request',
    instructions: 'only plan',
    max_output_tokens: 4096,
    store: false,
    reasoning: { summary: 'auto' },
  });
});
test('a completed refusal is visible and incomplete or internal-only output cannot finish a task', () => {
  const refusal = { ...msg(''), content: [{ type: 'refusal', refusal: 'Cannot help.' }] };
  assert.equal(
    parseCompletedResponse({ ...response, output: [refusal] }).text,
    'Cannot help.',
  );
  for (const value of [
    { ...response, status: 'incomplete' },
    { ...response, error: { message: 'secret-error' } },
    { ...response, output: [msg('hidden', 'commentary')] },
    { ...response, output: [{ ...msg('unfinished'), status: 'incomplete' }] },
  ])
    assert.throws(
      () => parseCompletedResponse(value),
      (e) => !e.message.includes('secret'),
    );
});
test('legacy chat is the default and never leaks private reasoning', async (t) => {
  const sent = calls(t, json(chat));
  let summary;
  assert.equal(
    await requestModel({ ...args, onSummary: (v) => (summary = v) }),
    'old answer',
  );
  assert.equal(summary, undefined);
  assert.equal(sent[0].url, 'https://mock.invalid/prefix/v1/chat/completions');
  assert.deepEqual(sent[0].body.messages, [{ role: 'user', content: 'request' }]);
  assert.equal(sent[0].opts.headers.Authorization, undefined);
});
test('auto only retries explicit endpoint incompatibility and uses same origin and payload', async (t) => {
  const sent = calls(
    t,
    json({ error: { code: 'unsupported_endpoint', message: 'unavailable' } }, 404),
    json(chat),
  );
  assert.equal(await requestModel({ ...args, wire: 'auto' }), 'old answer');
  assert.deepEqual(
    sent.map((x) => x.url),
    [
      'https://mock.invalid/prefix/v1/responses',
      'https://mock.invalid/prefix/v1/chat/completions',
    ],
  );
});
for (const [label, r] of [
  [
    'model missing',
    () => json({ error: { code: 'model_not_found', message: 'secret' } }, 404),
  ],
  ['ambiguous 404', () => json({}, 404)],
  ['auth', () => json({}, 401)],
  ['throttle', () => json({}, 429)],
  ['server failure', () => json({}, 502)],
  ['incomplete', () => json({ ...response, status: 'incomplete' })],
  ['bad JSON', () => new Response('secret-malformed')],
  ['oversized', () => new Response('secret'.repeat(190000))],
  [
    'missing stream terminal',
    () => stream({ type: 'response.output_text.done', text: 'partial' }, '[DONE]'),
  ],
]) {
  test('auto does not retry or reveal provider body on ' + label, async (t) => {
    const sent = calls(t, r(), json(chat));
    await assert.rejects(
      requestModel({ ...args, wire: 'auto' }),
      (e) => !e.message.includes('secret'),
    );
    assert.equal(sent.length, 1);
  });
}
test('Responses SSE reports only public deltas and uses the authoritative completed snapshot once', async (t) => {
  const added = (output_index, item) => ({
    type: 'response.output_item.added',
    output_index,
    item,
  });
  const delta = (type, output_index, delta) => ({
    type,
    output_index,
    content_index: 0,
    summary_index: 0,
    delta,
  });
  calls(
    t,
    stream(
      added(0, { type: 'reasoning', id: 'r' }),
      delta('response.reasoning_text.delta', 0, 'secret'),
      delta('response.reasoning_summary_text.delta', 0, 'public'),
      added(1, msg('', 'commentary')),
      delta('response.output_text.delta', 1, 'secret'),
      added(2, msg('', 'final_answer')),
      delta('response.output_text.delta', 2, 'part'),
      { type: 'response.completed', response },
      '[DONE]',
    ),
  );
  const partial = [],
    summaries = [];
  assert.equal(
    await requestModel({
      ...args,
      wire: 'responses',
      stream: true,
      onPartial: (v) => partial.push(v),
      onSummary: (v) => summaries.push(v),
    }),
    'answer',
  );
  assert.ok(partial.some((v) => v.summary === 'public'));
  assert.ok(partial.some((v) => v.text === 'part'));
  assert.doesNotMatch(JSON.stringify(partial), /secret/);
  assert.deepEqual(summaries, ['public summary']);
});
const cc = (delta, finish_reason = null) => ({
  choices: [{ index: 0, delta, finish_reason }],
});
function disconnect(contentType, ...objects) {
  const data = new TextEncoder().encode(
    objects.map((o) => 'data: ' + JSON.stringify(o) + '\n\n').join(''),
  );
  let first = true;
  return new Response(
    new ReadableStream({
      pull(c) {
        if (first) {
          first = false;
          c.enqueue(data);
        } else c.error(Error('secret transport error'));
      },
    }),
    { headers: { 'Content-Type': contentType } },
  );
}
const readError = (...objects) => disconnect('text/event-stream', ...objects);
test('transport read errors keep bounded, sanitized Chat content without a preview listener', async (t) => {
  calls(
    t,
    readError(
      cc({ role: 'assistant', reasoning_content: 'secret trace' }),
      cc({ content: '<think>secret markup</think>' + '界'.repeat(65000) }),
    ),
  );
  await assert.rejects(requestModel(args), (e) => {
    assert.ok(e instanceof ProviderStreamInterruption && isProviderStreamInterruption(e));
    assert.equal(e.wire, 'chat');
    assert.equal(e.partialText, '界'.repeat(64000));
    assert.doesNotMatch(JSON.stringify(e), /secret/);
    return true;
  });
});
test('Responses EOF preserves only framed deltas from the validated final assistant item', async (t) => {
  const item = (output_index, value) => ({
    type: 'response.output_item.added',
    output_index,
    item: value,
  });
  const delta = (output_index, item_id, value, type = 'response.output_text.delta') => ({
    type,
    output_index,
    item_id,
    delta: value,
  });
  calls(
    t,
    stream(
      item(0, { id: 'r', type: 'reasoning' }),
      delta(0, 'r', 'secret summary', 'response.reasoning_summary_text.delta'),
      item(1, { ...msg('', 'commentary'), id: 'c' }),
      delta(1, 'c', 'secret commentary'),
      item(2, { ...msg('', 'final_answer'), id: 'm' }),
      delta(2, 'wrong', 'secret mismatch'),
      delta(2, 'm', '正文'),
      item(3, { ...msg('', 'final_answer'), id: 'n' }),
      delta(3, 'n', '<think>secret other message</think>续文'),
    ),
  );
  await assert.rejects(
    requestModel({ ...args, wire: 'responses' }),
    (e) =>
      isProviderStreamInterruption(e) &&
      e.wire === 'responses' &&
      e.partialText === '正文\n续文',
  );
});
test('Chat stop remains authoritative if the connection resets before trailing metadata', async (t) => {
  calls(t, readError(cc({ content: '已完成' }, 'stop')));
  assert.equal(await requestModel(args), '已完成');
});
test('Chat DONE without a finish reason is an explicit incomplete generation', async (t) => {
  const sent = calls(t, stream(cc({ content: 'part' }), '[DONE]'), stream('[DONE]'));
  for (const partialText of ['part', ''])
    await assert.rejects(
      requestModel(args),
      (e) =>
        isProviderStreamInterruption(e) &&
        e.reason === 'missing_finish_reason' &&
        e.wire === 'chat' &&
        e.partialText === partialText,
    );
  assert.equal(sent.length, 2);
});
test('only SSE transport errors are classified as interruptions', async (t) => {
  const controller = new AbortController();
  const sent = calls(
    t,
    stream(cc({ content: 'part' }), '{'),
    stream(cc({ content: 'part' }), cc({}, 'tool_calls')),
    readError(cc({ content: 'part' }), cc({}, 'content_filter')),
    stream(cc({ content: 'x'.repeat(1024 * 1024) })),
    json({}, 502),
    readError(cc({ content: 'part' })),
  );
  for (let i = 0; i < 5; i++)
    await assert.rejects(requestModel(args), (e) => !isProviderStreamInterruption(e));
  await assert.rejects(
    requestModel({
      ...args,
      signal: controller.signal,
      onPartial: () => controller.abort(),
    }),
    (e) => e.name === 'AbortError' && !isProviderStreamInterruption(e),
  );
  assert.equal(sent.length, 6);
});
test('incomplete tool deltas and explicit response failures are never eligible for a retry', async (t) => {
  const sent = calls(
    t,
    readError(cc({ tool_calls: [{ function: { arguments: 'secret' } }] })),
    readError({
      type: 'response.function_call_arguments.delta',
      output_index: 0,
      delta: 'secret',
    }),
    readError({
      type: 'response.failed',
      response: { status: 'failed', error: { message: 'secret' } },
    }),
  );
  for (const wire of ['chat', 'auto', 'auto'])
    await assert.rejects(requestModel({ ...args, wire }), (e) => {
      assert.doesNotMatch(e.message, /secret/);
      return !isProviderStreamInterruption(e);
    });
  assert.equal(sent.length, 3);
});
test('non-stream read failure carries an ordinary error code and no public partial', async (t) => {
  calls(t, disconnect('application/json', chat));
  await assert.rejects(
    requestModel(args),
    (e) =>
      e.code === 'PROVIDER_BODY_READ_INTERRUPTED' &&
      !isProviderStreamInterruption(e) &&
      e.partialText === undefined,
  );
});
test('chat SSE combines only visible deltas, including a refusal, and keeps trailing usage', async (t) => {
  const sent = calls(
    t,
    stream(
      cc({ role: 'assistant', reasoning_content: 'secret' }),
      cc({ refusal: 'Sorry' }),
      cc({ refusal: '.' }, 'stop'),
      { choices: [], usage: { prompt_tokens: 3, completion_tokens: 1 } },
      '[DONE]',
    ),
  );
  const parts = [];
  let usage;
  assert.equal(
    await requestModel({
      ...args,
      stream: true,
      onPartial: (v) => parts.push(v),
      onUsage: (v) => (usage = v),
    }),
    'Sorry.',
  );
  assert.equal(sent[0].body.stream, true);
  assert.doesNotMatch(JSON.stringify(parts), /secret/);
  assert.equal(usage.inputTokens, 3);
});
for (const [label, events] of [
  ['no finish', [cc({ content: 'partial' }), '[DONE]']],
  ['tool result', [cc({ role: 'tool', content: 'secret' }, 'stop'), '[DONE]']],
]) {
  test('chat SSE cannot finish on ' + label, async (t) => {
    calls(t, stream(...events));
    await assert.rejects(requestModel(args));
  });
}
const clippedText = '<think>secret reasoning</think>可公开的半段文字';
const incomplete = {
  ...response,
  status: 'incomplete',
  incomplete_details: { reason: 'max_output_tokens' },
  output: [{ ...msg(clippedText, 'final_answer'), status: 'incomplete' }],
};
const chatReply = (reason, text) => ({
  choices: [
    { index: 0, finish_reason: reason, message: { role: 'assistant', content: text } },
  ],
});
for (const [name, wire, body] of [
  ['chat JSON', 'chat', () => json(chatReply('length', clippedText))],
  ['chat SSE', 'chat', () => stream(cc({ content: clippedText }, 'length'), '[DONE]')],
  ['Responses JSON', 'auto', () => json(incomplete)],
  [
    'Responses SSE',
    'auto',
    () => stream({ type: 'response.incomplete', response: incomplete }),
  ],
])
  test(
    name + ' returns the public partial answer with a visible output limit notice',
    async (t) => {
      const sent = calls(t, body());
      const previews = [];
      let notices = 0;
      const result = await requestModel({
        ...args,
        wire,
        onPartial: (p) => previews.push(p),
        onTruncated: () => notices++,
      });
      assert.match(result, /输出上限/);
      assert.match(result, /可公开的半段文字/);
      assert.doesNotMatch(JSON.stringify({ result, previews }), /secret/);
      assert.equal(sent.length, 1);
      assert.equal(notices, 1);
    },
  );
test('chat SSE accepts a fully framed stop followed by clean EOF and retains usage', async (t) => {
  calls(
    t,
    stream(cc({ content: '答复' }, 'stop'), {
      choices: [],
      usage: { prompt_tokens: 8, completion_tokens: 2 },
    }),
  );
  let usage,
    notices = 0;
  assert.equal(
    await requestModel({
      ...args,
      onUsage: (u) => (usage = u),
      onTruncated: () => notices++,
    }),
    '答复',
  );
  assert.equal(usage.outputTokens, 2);
  assert.equal(notices, 0);
});
test('a filtered terminal chunk never publishes its text', async (t) => {
  calls(t, stream(cc({ content: 'secret' }, 'content_filter'), '[DONE]'));
  const previews = [];
  await assert.rejects(
    requestModel({ ...args, onPartial: (p) => previews.push(p) }),
    /过滤/,
  );
  assert.deepEqual(previews, []);
});
test('only a completed snapshot is accepted by the external worker finish contract', () => {
  assert.throws(() => parseCompletedResponse(incomplete));
});
test('a response marked truncated retains every public character of a long reply', async (t) => {
  const text = '第壹节。'.repeat(12000);
  calls(t, stream(cc({ content: text }), cc({}, 'length'), '[DONE]'));
  const result = await requestModel(args);
  assert.ok(result.endsWith(text));
  assert.match(result.slice(0, 64), /截断/);
});
for (const [name, wire, body, expected] of [
  ['chat filtered', 'chat', () => json(chatReply('content_filter', 'secret')), /过滤/],
  [
    'chat tool call',
    'chat',
    () => stream(cc({ tool_calls: [] }, 'tool_calls'), '[DONE]'),
    /工具/,
  ],
  [
    'Responses filtered',
    'auto',
    () => json({ ...incomplete, incomplete_details: { reason: 'content_filter' } }),
    /过滤/,
  ],
  [
    'tool only',
    'auto',
    () => json({ ...response, output: [{ type: 'function_call', arguments: 'secret' }] }),
    /工具/,
  ],
  [
    'empty public answer at limit',
    'chat',
    () => json(chatReply('length', '<think>secret</think>')),
    /输出上限.*正文/,
  ],
  ['empty completed answer', 'chat', () => json(chatReply('stop', '   ')), /正文/],
  ['bad JSON', 'auto', () => new Response('secret'), /格式/],
  ['bad chat envelope', 'chat', () => json(null), /格式/],
  ['missing finish dispatch', 'chat', () => stream(cc({ content: 'secret' })), /中断/],
  [
    'missing Responses terminal',
    'auto',
    () => stream({ type: 'response.created' }),
    /中断/,
  ],
  [
    'incomplete frame after stop',
    'chat',
    () =>
      new Response(
        'data: ' + JSON.stringify(cc({ content: 'secret' }, 'stop')) + '\n\ndata: {',
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
    /中断/,
  ],
  [
    'body read error',
    'chat',
    () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.error(Error('secret'));
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
    /中断/,
  ],
  [
    'terminal status mismatch',
    'auto',
    () => stream({ type: 'response.completed', response: incomplete }),
    /格式/,
  ],
  [
    'inverse status mismatch',
    'auto',
    () => stream({ type: 'response.incomplete', response }),
    /格式/,
  ],
])
  test(name + ' reports a safe reason without a second request', async (t) => {
    const sent = calls(t, body());
    let notices = 0;
    await assert.rejects(
      requestModel({ ...args, wire, onTruncated: () => notices++ }),
      (e) => {
        assert.match(e.message, expected);
        assert.doesNotMatch(e.message, /secret/);
        return true;
      },
    );
    assert.equal(sent.length, 1);
    assert.equal(notices, 0);
  });
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0]);
const pdf = Buffer.from('%PDF-1.7\n% test document\n%%EOF');
const document = {
  name: '目录/资料.pdf',
  mime: 'application/pdf',
  data: pdf.toString('base64'),
};
for (const wire of ['responses', 'chat'])
  test(
    wire + ' sends a selected PDF with its base name and native file type',
    async (t) => {
      const sent = calls(t, json(wire === 'responses' ? response : chat));
      await requestModel({
        ...args,
        wire,
        documents: [document],
        images: [{ mime: 'image/png', data: png.toString('base64') }],
      });
      const content = (
        wire === 'responses' ? sent[0].body.input : sent[0].body.messages
      )[0].content;
      const file = {
        filename: '资料.pdf',
        file_data: 'data:application/pdf;base64,' + document.data,
      };
      assert.equal(content[0].text, 'request');
      assert.deepEqual(
        content[2],
        wire === 'responses' ? { type: 'input_file', ...file } : { type: 'file', file },
      );
    },
  );
test('raw PDF selection is bounded by count and aggregate decoded bytes and rejects mislabeled binary', async (t) => {
  const sent = calls(t, json(chat));
  const large = Buffer.alloc(3 * 1024 * 1024 + 1);
  large.write('%PDF-1.7');
  for (const documents of [
    [{ ...document, mime: 'text/plain' }],
    [{ ...document, data: png.toString('base64') }],
    Array(3).fill(document),
    Array(2).fill({ ...document, data: large.toString('base64') }),
  ])
    await assert.rejects(requestModel({ ...args, documents }));
  assert.equal(sent.length, 0);
});
for (const enabled of [false, true])
  test(
    'worker reads selected PDF bytes only with local PDF opt-in ' + enabled,
    async (t) => {
      const files = [],
        jobs = [];
      t.mock.method(globalThis, 'fetch', async (url, opts) => {
        const p = new URL(url).pathname;
        if (p.endsWith('/models')) return json({ data: [] });
        if (p.endsWith('/claim'))
          return json({
            task: {
              id: 'task',
              runtime: 4,
              instruction: '审阅',
              attachmentContext: '已选正文',
              files: [
                { id: 'private', name: 'private.pdf', size: pdf.length },
                { id: 'selected', name: '资料.pdf', size: pdf.length, selected: true },
              ],
            },
          });
        if (p.endsWith('/pulse')) return json({ status: 'running' });
        if (p.includes('/files/')) {
          files.push(p);
          return new Response(pdf);
        }
        if (p.endsWith('/completions')) {
          jobs.push(JSON.parse(opts.body));
          return json(chat);
        }
        if (p.endsWith('/finish')) return json({ ok: true });
        throw Error('unexpected route');
      });
      await work({
        room: 'https://room.invalid',
        token: 'token',
        modelPDF: enabled,
        model: 'test-model',
        base: 'https://provider.invalid',
        once: true,
        signal: new AbortController().signal,
        log: () => {},
      });
      assert.deepEqual(files, enabled ? ['/api/worker/files/task/selected'] : []);
      const content = jobs[0].messages.findLast(
        (message) => message.role === 'user',
      ).content;
      if (enabled) assert.equal(content[1].file.filename, '资料.pdf');
      else {
        assert.equal(typeof content, 'string');
        assert.match(content, /已选正文/);
      }
    },
  );
for (const wire of ['responses', 'chat'])
  test(wire + ' sends selected image as model input', async (t) => {
    const sent = calls(t, json(wire === 'responses' ? response : chat));
    await requestModel({
      ...args,
      wire,
      images: [{ mime: 'image/png', data: png.toString('base64') }],
    });
    const c = (wire === 'responses' ? sent[0].body.input : sent[0].body.messages)[0]
      .content;
    assert.equal(c[0].text, 'request');
    assert.equal(
      wire === 'responses' ? c[1].image_url : c[1].image_url.url,
      'data:image/png;base64,iVBORw0KGgoAAA==',
    );
  });
test('malformed or oversize image inputs fail before any network call', async (t) => {
  const sent = calls(t, json(chat));
  for (const images of [
    [{ mime: 'image/jpeg', data: png.toString('base64') }],
    [{ mime: 'image/png', data: 'https://mock.invalid' }],
    [{ mime: 'image/png', data: 'a'.repeat(9 * 1024 * 1024) }],
    Array(4).fill({ mime: 'image/png', data: png.toString('base64') }),
  ])
    await assert.rejects(requestModel({ ...args, images }));
  assert.equal(sent.length, 0);
});
test('worker keeps room and provider credentials separate and bounds the complete result envelope', async (t) => {
  let finish, request, claim;
  const readFiles = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const u = new URL(url);
    assert.equal(opts.redirect, 'error');
    if (u.hostname === 'provider.invalid') {
      assert.equal(opts.headers.Authorization, 'Bearer provider-key');
      if (u.pathname === '/v1/models') return json({ data: [] });
      assert.equal(u.pathname, '/v1/responses');
      request = JSON.parse(opts.body);
      return json({
        ...response,
        output: [
          {
            type: 'reasoning',
            summary: [{ type: 'summary_text', text: '界'.repeat(16000) }],
          },
          msg('\u0000'.repeat(50000) + '正文'),
        ],
      });
    }
    assert.equal(u.hostname, 'room.invalid');
    assert.equal(opts.headers.Authorization, 'Bearer room-key');
    if (u.pathname.endsWith('/claim')) {
      claim = JSON.parse(opts.body);
      return json({
        task: {
          id: 'task',
          runtime: 4,
          options: { mode: 'plan', maxOutputTokens: 8192 },
          instruction: '任务',
          attachmentContext: '选定的文档摘录',
          files: [
            { id: 'unselected', name: 'unrelated.txt', size: 1 },
            { id: 'image', name: 'selected.png', size: png.length, selected: true },
          ],
        },
      });
    }
    if (u.pathname.endsWith('/pulse')) return json({ status: 'running' });
    if (u.pathname.includes('/files/')) {
      readFiles.push(u.pathname);
      return new Response(png);
    }
    if (u.pathname.endsWith('/finish')) {
      assert.ok(Buffer.byteLength(opts.body) <= 98000);
      finish = JSON.parse(opts.body);
      return json({ ok: true });
    }
    throw Error('unexpected route');
  });
  await work({
    room: 'https://room.invalid',
    token: 'room-key',
    wire: 'responses',
    modelImages: true,
    model: 'test-model',
    base: 'https://provider.invalid',
    key: 'provider-key',
    once: true,
    signal: new AbortController().signal,
    log: () => {},
  });
  const content = request.input.findLast((message) => message.role === 'user').content;
  assert.deepEqual(readFiles, ['/api/worker/files/task/image']);
  assert.match(content[0].text, /选定的文档摘录/);
  assert.equal(claim.runtime, 4);
  assert.equal(claim.artifactTools, true);
  assert.equal(claim.nativeTools, true);
  assert.equal(claim.capabilities.outputLimit, true);
  assert.equal(request.max_output_tokens, 8192);
  assert.match(request.instructions, /plan/i);
  assert.equal(content[1].type, 'input_image');
  assert.equal(finish.ok, true);
  assert.ok(finish.text.length);
  assert.equal(finish.reasoningSummary, '界'.repeat(8000));
});
test('worker submits a native artifact to the room before using its receipt', async (t) => {
  const args = { filename: 'report.md', format: 'md', content: '# Results' };
  const receipt = { ok: true, fileId: 'room-file-id', filename: 'report.md' };
  let artifact, finish;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const route = new URL(url).pathname;
    if (route.endsWith('/models')) return json({ data: [] });
    const body = JSON.parse(opts.body);
    if (route.endsWith('/claim')) {
      assert.equal(body.runtime, 4);
      assert.equal(body.artifactTools, true);
      return json({
        task: {
          id: 'task',
          runtime: 4,
          formats: ['md'],
          instruction: '生成 Markdown 文档',
        },
      });
    }
    if (route.endsWith('/pulse')) {
      assert.ok(
        (body.events || []).every((event) =>
          ['model.start', 'commentary'].includes(event.type),
        ),
      );
      return json({ status: 'running' });
    }
    if (route.endsWith('/artifact')) {
      artifact = body;
      return json(receipt);
    }
    if (route.endsWith('/completions')) {
      assert.ok(body.tools.some((tool) => tool.function.name === 'artifact_create'));
      const output = body.messages.find((message) => message.role === 'tool');
      if (output) {
        assert.equal(output.tool_call_id, 'write-1');
        assert.deepEqual(JSON.parse(output.content), receipt);
        return json(chatReply('stop', '交付完成。'));
      }
      return json({
        model: 'test-model',
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'write-1',
                  type: 'function',
                  function: { name: 'artifact_create', arguments: JSON.stringify(args) },
                },
              ],
            },
          },
        ],
      });
    }
    if (route.endsWith('/finish')) {
      finish = body;
      return json({ ok: true });
    }
    throw Error('unexpected route');
  });
  await work({
    room: 'https://room.invalid',
    token: 'room-key',
    base: 'https://provider.invalid',
    model: 'test-model',
    once: true,
    signal: new AbortController().signal,
    log: () => {},
  });
  assert.deepEqual(artifact, { id: 'task', callId: 'write-1', ...args });
  assert.equal(finish.ok, true);
  assert.equal(finish.text, '交付完成。');
});

async function downloadWorkerKit(data) {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const server = fileURLToPath(new URL('../server.mjs', import.meta.url));
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, [server], {
    env: {
      ...process.env,
      PORT: String(port),
      COLLAB_DATA: data,
      LOCAL_ROUTER_BASE_URL: base,
    },
    windowsHide: true,
    stdio: 'ignore',
  });
  const exited = once(child, 'exit');
  try {
    for (let i = 0; i < 50; i++) {
      const health = await fetch(base + '/health', {
        signal: AbortSignal.timeout(1000),
      }).catch(() => null);
      if (health?.ok) break;
      if (child.exitCode !== null || i === 49)
        throw Error('Isolated download server did not start');
      await delay(50);
    }
    const owner = (await readFile(path.join(data, 'owner.key'), 'utf8')).trim();
    const response = await fetch(base + '/api/worker-kit', {
      headers: { Authorization: 'Bearer ' + owner },
      signal: AbortSignal.timeout(8000),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/zip');
    assert.match(response.headers.get('content-disposition'), /project-room-worker\.zip/);
    return Buffer.from(await response.arrayBuffer());
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
}

test('extracted worker ZIP streams public output and retries unacknowledged progress', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'worker-kit-test-'));
  try {
    const zip = await downloadWorkerKit(path.join(dir, 'room')),
      names = [];
    let offset = 0;
    while (zip.readUInt32LE(offset) === 0x04034b50) {
      const n = zip.readUInt16LE(offset + 26),
        start = offset + 30 + n + zip.readUInt16LE(offset + 28),
        end = start + zip.readUInt32LE(offset + 18);
      const name = zip.toString('utf8', offset + 30, offset + 30 + n);
      assert.ok(name.split('/').every((part) => part && part !== '.' && part !== '..'));
      assert.doesNotMatch(name, /[\\:]/);
      names.push(name);
      const destination = path.join(dir, name);
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, inflateRawSync(zip.subarray(start, end)));
      offset = end;
    }
    assert.deepEqual(names.sort(), [
      'src/providers/capabilities.mjs',
      'src/providers/codex-runner.mjs',
      'src/providers/codex-text.mjs',
      'src/providers/provider-response.mjs',
      'src/providers/provider-turn.mjs',
      'src/providers/public-answer.mjs',
      'src/runtime/agent-runtime.mjs',
      'src/runtime/legacy-tools.mjs',
      'src/runtime/native-session.mjs',
      'src/runtime/room-reader.mjs',
      'src/runtime/room-session.mjs',
      'src/runtime/worker.mjs',
      'worker.mjs',
      '远程执行器.md',
    ]);
    const extractedEntry = path.join(dir, 'worker.mjs');
    const repositoryEntry = fileURLToPath(new URL('../worker.mjs', import.meta.url));
    const fixtureRequests = [];
    const server = createServer((req, res) => {
      fixtureRequests.push([req.method, req.url, req.headers.authorization]);
      req.resume();
      res.setHeader('Content-Type', 'application/json');
      res.end(req.url === '/provider/v1/models' ? '{"data":[]}' : '{"task":null}');
    }).listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const base = 'http://127.0.0.1:' + server.address().port;
      const env = {
        ...process.env,
        WORKER_ROOM: base + '/room',
        WORKER_TOKEN: 'fixture-room-key',
        WORKER_MODE: 'model',
        WORKER_MODEL_BASE: base + '/provider',
        WORKER_MODEL: 'fixture-model',
        WORKER_MODEL_KEY: 'fixture-provider-key',
        WORKER_MODEL_WIRE: 'chat',
      };
      const run = promisify(execFile);
      for (const entry of [repositoryEntry, extractedEntry]) {
        const { stderr } = await run(process.execPath, [entry, '--once'], {
          env,
          cwd: dir,
          timeout: 8000,
          windowsHide: true,
        });
        assert.match(stderr, /执行器已启动/);
      }
      assert.deepEqual(fixtureRequests, [
        ['GET', '/provider/v1/models', 'Bearer fixture-provider-key'],
        ['POST', '/room/api/worker/claim', 'Bearer fixture-room-key'],
        ['GET', '/provider/v1/models', 'Bearer fixture-provider-key'],
        ['POST', '/room/api/worker/claim', 'Bearer fixture-room-key'],
      ]);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    const { work: downloadedWorker, safeBase } = await import(
      pathToFileURL(extractedEntry)
    );
    assert.equal(safeBase('https://room.invalid/'), 'https://room.invalid');
    assert.equal((await import(pathToFileURL(repositoryEntry))).work, work);
    let finish,
      finishStream,
      fallback,
      attempts = 0,
      ack = 0;
    const accepted = [];
    const encode = (entry) =>
      Buffer.from(
        'data: ' + (typeof entry === 'string' ? entry : JSON.stringify(entry)) + '\n\n',
      );
    const delta = (content, reason = null) => ({
      model: 'test-model',
      choices: [{ index: 0, delta: { content }, finish_reason: reason }],
    });
    t.mock.method(globalThis, 'fetch', async (url, opts) => {
      const route = new URL(url).pathname;
      if (route.endsWith('/models')) return json({ data: [] });
      const packet = JSON.parse(opts.body);
      if (route.endsWith('/claim')) {
        assert.equal(packet.liveUpdates, 1);
        return json({
          task: { id: 'task', runtime: 4, liveUpdates: 1, instruction: 'Summarize' },
        });
      }
      if (route.endsWith('/pulse')) {
        if (packet.seq === ack + 1) {
          accepted.push(packet);
          ack = packet.seq;
        }
        if (packet.seq === 1 && ++attempts === 1) throw Error('Lost acknowledgment');
        if (packet.live) {
          assert.ok(packet.live.text.startsWith('Public draft'));
          assert.equal(finish, undefined);
          finishStream?.();
        }
        return json({ status: 'running', ack });
      }
      if (route.endsWith('/completions')) {
        assert.equal(packet.stream, true);
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encode(delta('<think>PRIVATE</think>Public draft')));
              finishStream = () => {
                clearTimeout(fallback);
                finishStream = undefined;
                controller.enqueue(encode(delta(' complete', 'stop')));
                controller.enqueue(encode('[DONE]'));
                controller.close();
              };
              fallback = setTimeout(finishStream, 2500);
            },
            cancel() {
              clearTimeout(fallback);
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } },
        );
      }
      if (route.endsWith('/finish')) {
        finish = packet;
        return json({ ok: true });
      }
      throw Error('unexpected route');
    });
    await downloadedWorker({
      room: 'https://room.invalid',
      token: 'room-key',
      base: 'https://provider.invalid',
      model: 'test-model',
      once: true,
      signal: AbortSignal.timeout(4000),
      log: () => {},
    });
    assert.equal(attempts, 2);
    assert.equal(
      accepted
        .flatMap((packet) => packet.events || [])
        .filter((event) => event.type === 'model.start').length,
      1,
    );
    assert.ok(accepted.some((packet) => packet.live?.text === 'Public draft'));
    assert.equal(finish.ok, true);
    assert.equal(finish.text, 'Public draft complete');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

let budgetOptions, gemini, budgetDb, budgetDir;
before(async () => {
  budgetDir = await mkdtemp(path.join(os.tmpdir(), 'collab-output-budget-'));
  const prior = process.env.COLLAB_DATA;
  process.env.COLLAB_DATA = budgetDir;
  budgetOptions = await import('../src/server/task-options.mjs');
  ({ db: budgetDb } = await import('../src/server/store.mjs'));
  ({ gemini } = await import('../src/runtime/jobs.mjs'));
  if (prior === undefined) delete process.env.COLLAB_DATA;
  else process.env.COLLAB_DATA = prior;
});
after(async () => {
  budgetDb?.close();
  if (budgetDir) await rm(budgetDir, { recursive: true, force: true, maxRetries: 3 });
});

test('room keeps automatic output implicit and validates exact manual limits against worker support', async () => {
  const { available, selectOptions, updateWorkerCaps } = budgetOptions;
  updateWorkerCaps('provider', { adapter: 'provider', outputLimit: true });
  updateWorkerCaps('legacy', { adapter: 'provider' });
  updateWorkerCaps('cli', { adapter: 'codex', outputLimit: true });
  assert.deepEqual(await selectOptions('provider', {}, true), {});
  for (const limit of [1024, 32768])
    assert.equal(
      (await selectOptions('provider', { maxOutputTokens: limit }, false))
        .maxOutputTokens,
      limit,
    );
  for (const limit of [null, '1024', 1023, 32769, 1024.5])
    await assert.rejects(selectOptions('provider', { maxOutputTokens: limit }, true), {
      status: 400,
    });
  for (const name of ['cli', 'legacy']) {
    assert.equal((await available(name, true)).outputLimit, false);
    await assert.rejects(selectOptions(name, { maxOutputTokens: 1024 }, true), {
      status: 400,
    });
  }
});

for (const [wire, documentTask, limit, expected] of [
  ['chat', false, undefined, [4096, 16384]],
  ['responses', true, undefined, [16384, 32768]],
  ['chat', true, 3072, [3072]],
])
  test(
    wire + ' handles an empty output-limit stop with budgets ' + expected.join(', '),
    async (t) => {
      const blank =
        wire === 'chat'
          ? json(chatReply('length', '<think>secret</think>'))
          : json({ ...incomplete, output: [] });
      const sent = calls(t, blank, json(wire === 'chat' ? chat : response));
      const settings = {
        base: 'http://localhost:8045',
        key: 'fake',
        wire,
        model: 'test-model',
        stream: true,
        claimRecovery: () => true,
        documentTask,
        ...(limit === undefined ? {} : { maxOutputTokens: limit }),
      };
      const result = gemini(
        'neon',
        'instructions and committed tool results',
        undefined,
        settings,
      );
      if (limit === undefined)
        assert.equal(await result, wire === 'chat' ? 'old answer' : 'answer');
      else await assert.rejects(result, /输出上限.*正文/);
      const field = wire === 'chat' ? 'max_tokens' : 'max_output_tokens';
      assert.deepEqual(
        sent.map((x) => x.body[field]),
        expected,
      );
      if (sent.length === 2) {
        const [first, second] = sent;
        assert.equal(second.url, first.url);
        assert.deepEqual(second.body, { ...first.body, [field]: expected[1] });
      }
    },
  );

test('an automatic budget does not retry a usable, filtered, cancelled, or non-loopback result', async (t) => {
  const ctl = new AbortController();
  const sent = calls(
    t,
    json(chatReply('length', clippedText)),
    json(chatReply('content_filter', '')),
    json(chatReply('length', '')),
  );
  const settings = {
    base: 'http://localhost:8045',
    key: 'fake',
    wire: 'chat',
    stream: true,
    claimRecovery: () => assert.fail('must not claim retry'),
  };
  assert.match(await gemini('neon', 'work', undefined, settings), /可公开的半段文字/);
  await assert.rejects(gemini('neon', 'work', undefined, settings), /过滤/);
  await assert.rejects(
    gemini('neon', 'work', undefined, { ...settings, base: 'https://provider.invalid' }),
    /输出上限/,
  );
  ctl.abort();
  await assert.rejects(gemini('neon', 'work', ctl.signal, settings), {
    name: 'AbortError',
  });
  assert.equal(sent.length, 3);
});
