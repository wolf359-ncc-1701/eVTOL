import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { requestModel } from '../src/providers/provider-response.mjs';

const live = process.env.ROOM_LIVE_ACCEPTANCE === '1';
const configuredDisabled = new Set(
  (process.env.COLLAB_DISABLED_AGENTS || '').split(',').filter(Boolean),
);
const base = 'http://127.0.0.1:8045';
const models = ['opus', 'sonnet'].flatMap((family) =>
  ['', '-low', '-medium', '-high'].map((effort) => `claude-${family}-5-5${effort}`),
);
const ids = ['amber.txt', 'bravo.txt', 'cello.txt', 'delta.txt', 'ember.txt'];
const tools = [
  {
    name: 'read_fixture',
    description: 'Read the opaque marker from one synthetic fixture.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', enum: ids } },
      required: ['id'],
      additionalProperties: false,
    },
  },
];
const prompt = [
  'First issue a single parallel batch of five native read_fixture calls.',
  'Use exactly one call for each ID: ' + ids.join(', ') + '.',
  'When the results return, print the five exact ID=MARKER pairs, one pair per line in ID order.',
  'Use each returned ID and its own marker. No headings, bullets, or code fences before the pairs.',
  'After the pairs, add at least 800 characters of plain prose about why synthetic fixture checks are useful.',
  'Do not repeat the markers in the prose.',
].join('\n');
const exchanges = new AsyncLocalStorage();

test('Responses partial output excludes explicitly non-final Claude messages and mismatched items', async () => {
  const message = (id, phase) => ({ type: 'message', role: 'assistant', phase, id });
  const frames = [
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: message('msg_commentary', 'commentary'),
    },
    {
      type: 'response.output_text.delta',
      output_index: 0,
      item_id: 'msg_commentary',
      delta: 'commentary ONLY',
    },
    {
      type: 'response.output_item.added',
      output_index: 1,
      item: message('msg_analysis', 'analysis'),
    },
    {
      type: 'response.output_text.delta',
      output_index: 1,
      item_id: 'msg_analysis',
      delta: 'analysis ONLY',
    },
    {
      type: 'response.output_item.added',
      output_index: 2,
      item: { type: 'reasoning', id: 'rs_thought' },
    },
    {
      type: 'response.output_text.delta',
      output_index: 2,
      item_id: 'rs_thought',
      delta: 'thought ONLY',
    },
    {
      type: 'response.output_item.added',
      output_index: 3,
      item: { type: 'function_call', id: 'fc_read' },
    },
    {
      type: 'response.function_call_arguments.delta',
      output_index: 3,
      item_id: 'fc_read',
      delta: 'arguments ONLY',
    },
    {
      type: 'response.output_item.added',
      output_index: 4,
      item: message('msg_answer', 'final_answer'),
    },
    {
      type: 'response.output_text.delta',
      output_index: 4,
      item_id: 'msg_commentary',
      delta: 'wrong ID ONLY',
    },
    {
      type: 'response.output_text.delta',
      output_index: 4,
      item_id: 'msg_answer',
      delta: 'Public',
    },
    {
      type: 'response.completed',
      response: {
        status: 'completed',
        output: [
          {
            ...message('msg_answer', 'final_answer'),
            content: [{ type: 'output_text', text: 'Public final' }],
          },
        ],
      },
    },
  ];
  const original = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      frames.map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n').join(''),
      { headers: { 'Content-Type': 'text/event-stream' } },
    );
  try {
    const partials = [];
    const result = await requestModel({
      base,
      model: 'claude-opus-5-5',
      wire: 'responses',
      prompt: 'synthetic',
      stream: true,
      onPartial(partial) {
        partials.push(partial);
      },
    });
    assert.deepEqual(partials, [{ text: 'Public', summary: '' }]);
    assert.equal(result, 'Public final');
  } finally {
    globalThis.fetch = original;
  }
});

async function credentials() {
  if (process.env.LOCAL_ROUTER_API_KEY) return process.env.LOCAL_ROUTER_API_KEY;
  const file = path.join(
    homedir(),
    '.agents',
    'skills',
    'local-router-model',
    'config.local.json',
  );
  const config = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  assert.ok(config.api_key, '8045 router authentication is required');
  return config.api_key;
}

function observeTransport(fetch) {
  return async (input, options) => {
    const exchange = exchanges.getStore();
    const response = await fetch(input, options);
    if (!exchange || !response.body) return response;
    exchange.httpStatus = response.status;
    exchange.sse = /^text\/event-stream\b/i.test(
      response.headers.get('content-type') || '',
    );
    if (!exchange.sse) return response;
    const decoder = new TextDecoder();
    let pending = '';
    let chunkIndex = 0;
    const announcements = new Map();
    const publicParts = new Map();
    function countFrame(line) {
      if (!line.startsWith('data: ')) return;
      let event;
      try {
        event = JSON.parse(line.slice(6));
      } catch {
        return;
      }
      if (event.type === 'response.output_item.added' && event.item?.type === 'message') {
        announcements.set(event.output_index, event.item);
        exchange.messageAnnouncements = (exchange.messageAnnouncements || 0) + 1;
        exchange.announcedMessage = {
          numericIndex: Number.isSafeInteger(event.output_index),
          assistant: event.item.role === 'assistant',
          finalPhase: event.item.phase == null || event.item.phase === 'final_answer',
          commentary: event.item.phase === 'commentary',
          hasId: typeof event.item.id === 'string',
        };
      }
      if (
        event.type === 'response.content_part.added' &&
        event.part?.type === 'output_text'
      ) {
        const item = announcements.get(event.output_index);
        exchange.textPart = {
          itemIdMatches: Boolean(item && event.item_id === item.id),
          numericIndex: Number.isSafeInteger(event.content_index),
        };
        if (exchange.textPart.itemIdMatches && exchange.textPart.numericIndex) {
          const parts = publicParts.get(event.output_index) || new Set();
          parts.add(event.content_index);
          publicParts.set(event.output_index, parts);
        }
      }
      if (event.type === 'response.completed') exchange.terminalChunk = chunkIndex;
      if (
        !exchange.terminalChunk &&
        event.type === 'response.output_text.delta' &&
        typeof event.delta === 'string' &&
        event.delta.length > 0
      ) {
        exchange.textDeltas = (exchange.textDeltas || 0) + 1;
        const item = announcements.get(event.output_index);
        exchange.deltaAssociation ??= {
          numericIndex: Number.isSafeInteger(event.output_index),
          numericContentIndex: Number.isSafeInteger(event.content_index),
          announcedIndex: Boolean(item),
          itemIdPresent: event.item_id != null,
          itemIdMatches: Boolean(item && event.item_id === item.id),
        };
        if (
          item?.role === 'assistant' &&
          event.item_id === item.id &&
          typeof item.id === 'string'
        ) {
          if (item.phase == null || item.phase === 'final_answer') {
            exchange.matchingFinalDeltas = (exchange.matchingFinalDeltas || 0) + 1;
          } else if (
            item.phase === 'commentary' &&
            publicParts.get(event.output_index)?.has(event.content_index)
          ) {
            exchange.matchingCommentaryDeltas =
              (exchange.matchingCommentaryDeltas || 0) + 1;
            exchange.firstCommentaryChunk ??= chunkIndex;
          }
        }
      }
    }
    const stream = response.body.pipeThrough(
      new TransformStream({
        transform(chunk, controller) {
          chunkIndex++;
          if (String(input).endsWith('/responses')) {
            const lines = (pending + decoder.decode(chunk, { stream: true })).split(
              /\r?\n/,
            );
            pending = lines.pop();
            for (const line of lines) countFrame(line);
          }
          controller.enqueue(chunk);
        },
        flush() {
          exchange.bodyEnded = true;
        },
      }),
    );
    return new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

async function roundTrip(model, wire, key, record) {
  const messages = [
    { role: 'system', content: 'Use only the registered synthetic read tool.' },
    { role: 'user', content: prompt },
  ];
  const reports = [];
  record.rounds = reports;
  async function turn(finalOnly) {
    const exchange = { phase: finalOnly ? 'final' : 'calls', sse: false, bodyEnded: false };
    reports.push(exchange);
    let freshPreview = '';
    const result = await exchanges.run(exchange, () =>
      requestModel({
        base,
        key,
        model,
        wire,
        stream: true,
        maxOutputTokens: 8192,
        signal: AbortSignal.timeout(85000),
        turn: { messages, tools: finalOnly ? [] : tools, finalOnly },
        onSummary() {},
        onUsage(usage) {
          exchange.served = usage.model;
        },
        onPartial({ text }) {
          if (!finalOnly || !text) return;
          exchange.callbacks = (exchange.callbacks || 0) + 1;
          if (!exchange.bodyEnded && !freshPreview) freshPreview = text;
        },
      }),
    );
    exchange.incremental = Boolean(
      freshPreview &&
        result.text.startsWith(freshPreview) &&
        freshPreview.length < result.text.length,
    );
    if (finalOnly) {
      exchange.previewCharacters = freshPreview.length;
      exchange.finalCharacters = result.text.length;
    }
    exchange.callCount = result.calls.length;
    assert.equal(exchange.sse, true, 'router must use SSE for this stream request');
    const isAlias = /5-5$/.test(model);
    assert.ok(
      exchange.served === model || (isAlias && exchange.served === model + '-high'),
      'router usage must identify the requested Claude alias or its high-effort default',
    );
    return result;
  }
  const first = await turn(false);
  assert.equal(
    first.calls.length,
    ids.length,
    'one model turn must issue all five native calls',
  );
  assert.equal(
    new Set(first.calls.map((call) => call.id)).size,
    ids.length,
    'provider call IDs must be distinct',
  );
  const requested = first.calls.map((call) => {
    assert.equal(call.name, 'read_fixture');
    return JSON.parse(call.arguments).id;
  });
  assert.deepEqual(requested.toSorted(), ids);
  messages.push({
    role: 'assistant',
    content: first.text || null,
    responseItems: first.items,
    tool_calls: first.calls.map(({ id, name, arguments: args }) => ({
      id,
      type: 'function',
      function: { name, arguments: args },
    })),
  });
  const markers = new Map(
    ids.map((id) => [id, 'MARKER_' + randomBytes(10).toString('hex')]),
  );
  for (const call of first.calls.toReversed()) {
    const { id } = JSON.parse(call.arguments);
    messages.push({
      role: 'tool',
      tool_call_id: call.id,
      content: JSON.stringify({ id, marker: markers.get(id) }),
    });
  }
  const final = await turn(true);
  assert.equal(final.calls.length, 0);
  const lines = new Set(final.text.split(/\r?\n/).map((line) => line.trim()));
  record.paired = ids.filter((id) => lines.has(id + '=' + markers.get(id))).length;
  assert.equal(
    record.paired,
    ids.length,
    'response must correlate all five fresh, reverse-order receipts',
  );
  const finalExchange = reports[1];
  record.supportsFinalTextPreview = finalExchange.incremental;
  if (
    wire === 'responses' &&
    finalExchange.matchingCommentaryDeltas &&
    !finalExchange.matchingFinalDeltas
  ) {
    // 8045 currently labels this wire's early Claude text as commentary.
    // It must not be presented as final text before the completed envelope.
    assert.equal(
      finalExchange.callbacks || 0,
      0,
      'commentary must not be presented as final text',
    );
    assert.ok(
      finalExchange.firstCommentaryChunk < finalExchange.terminalChunk,
      'router must emit valid commentary in an earlier transport chunk than the terminal response',
    );
    return;
  }
  assert.equal(
    finalExchange.incremental,
    true,
    'preview must show a strict final-text prefix before the SSE body closes',
  );
}

if (live && (!configuredDisabled.has('opus') || !configuredDisabled.has('sonnet')))
  test(
    'Claude aliases correlate native receipts on both protocols and stream public final text where available',
    { concurrency: 3, timeout: 600_000 },
    async (t) => {
    const key = await credentials();
    const original = globalThis.fetch;
    globalThis.fetch = observeTransport(original);
    try {
      const matrix = models.flatMap((model) =>
        ['chat', 'responses'].map((wire) => [model, wire]),
      );
      await Promise.all(
        matrix.map(([model, wire]) =>
          t.test(model + ' ' + wire, { timeout: 180_000 }, async (subtest) => {
            const record = { requested: model, wire };
            const started = Date.now();
            try {
              await roundTrip(model, wire, key, record);
            } finally {
              subtest.diagnostic(
                JSON.stringify({ ...record, elapsedMs: Date.now() - started }),
              );
            }
          }),
        ),
      );
    } finally {
      globalThis.fetch = original;
    }
  },
);
