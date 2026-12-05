import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  requestModel,
  isProviderStreamInterruption,
} from '../src/providers/provider-response.mjs';
import { roomMessagesFor } from '../src/runtime/room-session.mjs';

const tools = [
  {
    name: 'read_probe',
    description: 'Read one synthetic item',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
  },
];
const messages = [{ role: 'user', content: 'original' }];
const call = {
  id: 'call_1',
  type: 'function',
  function: { name: 'read_probe', arguments: '{"id":"one"}' },
};
const responseCall = {
  id: 'fc_1',
  type: 'function_call',
  call_id: 'call_1',
  name: 'read_probe',
  arguments: '{"id":"one"}',
};

const chat = (message, finish = 'stop') => ({
  choices: [{ message: { role: 'assistant', ...message }, finish_reason: finish }],
});
const responses = (output, status = 'completed') => ({
  status,
  output,
  ...(status === 'incomplete'
    ? { incomplete_details: { reason: 'max_output_tokens' } }
    : {}),
});
const frame = (data) => 'data: ' + JSON.stringify(data) + '\n\n';
const chunk = (delta, finish_reason = null) => ({
  choices: [{ index: 0, delta, finish_reason }],
});

async function withReplies(replies, exercise) {
  const original = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (_url, options) => {
    bodies.push(JSON.parse(options.body));
    assert.ok(replies.length);
    const reply = replies.shift();
    if (reply instanceof Response) return reply;
    return typeof reply === 'string'
      ? new Response(reply, { headers: { 'content-type': 'text/event-stream' } })
      : Response.json(reply);
  };
  try {
    await exercise(bodies);
    assert.equal(replies.length, 0);
  } finally {
    globalThis.fetch = original;
  }
}

function model(wire, messages, finalOnly = false, stream = false, extra = {}) {
  return requestModel({
    base: 'http://test.invalid',
    model: 'mock',
    wire,
    prompt: 'original',
    stream,
    turn: { messages, tools, finalOnly },
    ...extra,
  });
}

test('Chat round trip keeps call signatures and attachments on the original user message', async () => {
  const signed = {
    ...call,
    extra_content: { google: { thought_signature: 'protocol-state' } },
  };
  await withReplies(
    [chat({ tool_calls: [signed] }, 'tool_calls'), chat({ content: 'fresh' })],
    async (bodies) => {
      const images = [{ mime: 'image/png', data: 'iVBORw0KGgo=' }];
      const first = await model('chat', messages, false, false, { images });
      assert.deepEqual(first.calls, [
        { id: 'call_1', name: 'read_probe', arguments: '{"id":"one"}' },
      ]);
      const second = await model(
        'chat',
        [
          ...messages,
          { role: 'assistant', responseItems: first.items, tool_calls: [call] },
          { role: 'tool', tool_call_id: 'call_1', content: 'fresh' },
        ],
        true,
        false,
        { images },
      );
      assert.deepEqual(second.calls, []);
      assert.equal(second.text, 'fresh');
      assert.equal(bodies[0].parallel_tool_calls, true);
      assert.equal(bodies[1].tool_choice, 'none');
      assert.equal(bodies[1].messages[0].content[1].type, 'image_url');
      assert.deepEqual(bodies[1].messages[1].tool_calls, [signed]);
      assert.deepEqual(bodies[1].messages[2], {
        role: 'tool',
        tool_call_id: 'call_1',
        content: 'fresh',
      });
    },
  );
});

test('Responses honors stateless items and call_id', async () => {
  const reasoning = {
    id: 'rs_1',
    type: 'reasoning',
    summary: [],
    encrypted_content: 'opaque',
  };
  const answer = {
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text: 'fresh' }],
  };
  await withReplies(
    [responses([reasoning, responseCall]), responses([answer])],
    async (bodies) => {
      const first = await model('responses', messages);
      assert.deepEqual(first.calls, [
        { id: 'call_1', name: 'read_probe', arguments: '{"id":"one"}' },
      ]);
      const second = await model(
        'responses',
        [
          ...messages,
          { role: 'assistant', responseItems: first.items, tool_calls: [call] },
          { role: 'tool', tool_call_id: 'call_1', content: 'fresh' },
        ],
        true,
      );
      assert.equal(second.text, 'fresh');
      assert.equal(bodies[0].store, false);
      assert.deepEqual(bodies[1].input.slice(1), [
        reasoning,
        responseCall,
        { type: 'function_call_output', call_id: 'call_1', output: 'fresh' },
      ]);
    },
  );
});

test('Chat SSE combines fragments and rejects unconfirmed transport', async () => {
  const start = frame(
    chunk({
      tool_calls: [
        {
          index: 0,
          id: 'call_1',
          type: 'function',
          function: { name: 'read_', arguments: '{"id":' },
        },
      ],
    }),
  );
  const end = frame(
    chunk(
      { tool_calls: [{ index: 0, function: { name: 'probe', arguments: '"one"}' } }] },
      'tool_calls',
    ),
  );
  await withReplies([start + end + 'data: [DONE]\n\n', start + end], async () => {
    const result = await model('chat', messages, false, true);
    assert.deepEqual(result.calls, [
      { id: 'call_1', name: 'read_probe', arguments: '{"id":"one"}' },
    ]);
    await assert.rejects(
      model('chat', messages, false, true),
      isProviderStreamInterruption,
    );
  });
});

test('Responses SSE trusts a complete terminal envelope, never partial calls', async () => {
  const start = frame({
    type: 'response.output_item.added',
    output_index: 0,
    item: responseCall,
  });
  const terminal = frame({
    type: 'response.completed',
    response: responses([responseCall]),
  });
  await withReplies([start + terminal, start], async () => {
    const result = await model('responses', messages, false, true);
    assert.deepEqual(result.calls, [
      { id: 'call_1', name: 'read_probe', arguments: '{"id":"one"}' },
    ]);
    await assert.rejects(
      model('responses', messages, false, true),
      isProviderStreamInterruption,
    );
  });
});

test('Responses SSE rejects a completed snapshot missing an announced call', async () => {
  const other = { ...responseCall, id: 'fc_2', call_id: 'call_2' };
  const first = frame({
    type: 'response.output_item.added',
    output_index: 0,
    item: responseCall,
  });
  const second = frame({
    type: 'response.output_item.added',
    output_index: 1,
    item: other,
  });
  const terminal = frame({
    type: 'response.completed',
    response: responses([responseCall]),
  });
  await withReplies([first + second + terminal], async () => {
    await assert.rejects(model('responses', messages, false, true), /工具调用/);
  });
});

test('native calls cannot survive truncation, malformed arguments, duplicate IDs, or a final-only turn', async () => {
  const broken = { ...call, function: { ...call.function, arguments: '{"id":' } };
  await withReplies(
    [
      chat({ tool_calls: [call] }, 'length'),
      chat({ tool_calls: [broken] }, 'tool_calls'),
      chat({ tool_calls: [call, call] }, 'tool_calls'),
      chat({ tool_calls: [call] }, 'tool_calls'),
      responses([responseCall], 'incomplete'),
    ],
    async () => {
      for (const finalOnly of [false, false, false, true]) {
        await assert.rejects(model('chat', messages, finalOnly));
      }
      await assert.rejects(model('responses', messages));
    },
  );
});

test('room system rules and worker instructions survive both wires and media stays on the current task', async () => {
  const initial = roomMessagesFor({
    profile: { persona: 'Room persona', mode: 'plan' },
    ctx: {
      history: [{ author: 'Fixture', text: 'Prior message' }],
      instruction: 'Read the current task',
    },
  });
  const answer = {
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text: 'done' }],
  };
  await withReplies([chat({ content: 'done' }), responses([answer])], async (bodies) => {
    for (const wire of ['chat', 'responses']) {
      const result = await requestModel({
        base: 'http://test.invalid',
        model: 'mock',
        wire,
        prompt: 'ignored',
        instructions: 'Worker plan instructions',
        images: [{ mime: 'image/png', data: 'iVBORw0KGgo=' }],
        turn: { messages: initial, tools: [], finalOnly: true },
      });
      assert.equal(result.text, 'done');
    }
    const [chatBody, responsesBody] = bodies;
    assert.equal(chatBody.messages[0].content, 'Worker plan instructions');
    assert.equal(responsesBody.instructions, 'Worker plan instructions');
    for (const history of [chatBody.messages.slice(1), responsesBody.input]) {
      assert.deepEqual(history.slice(0, -1), initial.slice(0, -1));
      assert.equal(history.at(-1).content[0].text, initial.at(-1).content);
      assert.equal(history.at(-1).content.length, 2);
    }
    assert.equal(chatBody.tools, undefined);
    assert.equal(responsesBody.tools, undefined);
  });
});

test('auto pins the successful wire after native calls have begun', async () => {
  const unsupported = new Response('', { status: 405 });
  await withReplies(
    [unsupported, chat({ tool_calls: [call] }, 'tool_calls'), chat({ content: 'done' })],
    async (bodies) => {
      const first = await model('auto', messages);
      const result = await model(
        'auto',
        [
          ...messages,
          { role: 'assistant', tool_calls: [call], responseItems: first.items },
          { role: 'tool', tool_call_id: 'call_1', content: 'fresh' },
        ],
        true,
      );
      assert.equal(result.text, 'done');
      assert.equal(bodies.length, 3);
      assert.ok(bodies[0].input);
      assert.ok(bodies[1].messages);
      assert.ok(bodies[2].messages);
    },
  );
});
