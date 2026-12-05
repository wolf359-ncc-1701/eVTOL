import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';

let dir, db, child, ended, url, token, owner;
const endpoint = '/v1/responses',
  model = 'project-codex';
const post = (input, extra = {}, auth = token, route = endpoint, signal) =>
  fetch(url + route, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, input, ...extra }),
    signal,
  });
async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await delay(20);
  }
  assert.fail('isolated bridge did not reach the expected state');
}
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'responses-bridge-'));
  const probe = http.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  assert.notEqual(port, 8787);
  url = 'http://127.0.0.1:' + port;
  const bus = new URL('../src/server/task-events.mjs', import.meta.url).href;
  const server = new URL('../server.mjs', import.meta.url).href;
  const bootstrap = `
    const {publishTaskSnapshot,publishTaskTerminal}=await import(${JSON.stringify(bus)});
    process.on('message',({id,snapshot,fastDeadline})=>{
      if(fastDeadline){
        const original=globalThis.setTimeout;
        globalThis.setTimeout=(callback,ms,...args)=>{
          if(ms!==420000) return original(callback,ms,...args);
          globalThis.setTimeout=original;
          return original(callback,120,...args);
        };
        process.send('deadline-ready');
        return;
      }
      if(snapshot) publishTaskSnapshot({id},snapshot);
      else publishTaskTerminal({id});
    });
    await import(${JSON.stringify(server)});
  `;
  child = spawn(process.execPath, ['--input-type=module', '-e', bootstrap], {
    env: { ...process.env, COLLAB_DATA: dir, PORT: String(port) },
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  ended = once(child, 'exit');
  await until(() =>
    fetch(url + '/health')
      .then((r) => r.ok)
      .catch(() => false),
  );
  token = await readFile(path.join(dir, 'webui.key'), 'utf8');
  owner = await readFile(path.join(dir, 'owner.key'), 'utf8');
  db = new DatabaseSync(path.join(dir, 'room.sqlite'));
  assert.ok(
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='room_result_summary'",
      )
      .get(),
    'room startup migrates result summaries',
  );
});
after(async () => {
  try {
    db?.close();
    if (child && !child.exitCode && !child.signalCode) child.kill();
    if (ended) await ended;
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
const pending = (marker, ms) =>
  until(
    () =>
      db
        .prepare("SELECT * FROM tasks WHERE instruction LIKE ? AND status='approval'")
        .get('%' + marker + '%'),
    ms,
  );
// Never set tasks to queued/running. Emulate a recorded terminal result atomically so no inference can start.
function terminal(task, status, text, summary) {
  db.exec('BEGIN');
  try {
    if (text) {
      const id = db
        .prepare(
          'INSERT INTO messages(thread,author,text,time,kind,nonce) VALUES(?,?,?,?,?,?)',
        )
        .run(
          'general',
          'codex',
          text,
          new Date().toISOString(),
          status === 'done' ? 'result' : 'error',
          'job:' + task.id,
        ).lastInsertRowid;
      if (summary)
        db.prepare('INSERT INTO room_result_summary(message,summary) VALUES(?,?)').run(
          id,
          summary,
        );
    }
    db.prepare('UPDATE tasks SET status=? WHERE id=?').run(status, task.id);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  child.send({ id: task.id });
}
function decode(s) {
  return s
    .trim()
    .split(/\r?\n\r?\n/)
    .filter((x) => x && !x.startsWith(':'))
    .map((x) => {
      const [event, data] = x.split(/\r?\n/),
        body = JSON.parse(data.replace(/^data: /, ''));
      assert.equal(event, 'event: ' + body.type);
      return body;
    });
}
test('bridge validates fields and access without queuing work', async () => {
  assert.equal((await post('x', {}, 'wrong')).status, 401);
  assert.equal((await post('x', {}, owner)).status, 404);
  assert.equal(
    (await fetch(url + '/api/state', { headers: { Authorization: 'Bearer ' + token } }))
      .status,
    403,
  );
  for (const [input, options, param] of [
    ['x', { tools: [{ type: 'function' }] }, 'tools'],
    ['x', { previous_response_id: 'resp_x' }, 'previous_response_id'],
    [
      [{ role: 'user', content: [{ type: 'input_image', image_url: 'test' }] }],
      {},
      'input[0].content[0].type',
    ],
    ['x', { store: true }, 'store'],
    ['x', { reasoning: { effort: 'high' } }, 'reasoning.effort'],
    ['x', { stream: 'true' }, 'stream'],
    ['x', { text: { format: { type: 'json_schema' } } }, 'text.format.type'],
    ['x', { include: ['reasoning.encrypted_content'] }, 'include'],
    ['x', { temperature: 0.1 }, 'temperature'],
    ['x'.repeat(24001), {}, 'input'],
  ]) {
    const r = await post(input, options);
    assert.equal(r.status, 400);
    const { error } = await r.json();
    assert.equal(error.type, 'invalid_request_error');
    assert.equal(error.param, param);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM tasks').get().n, 0);
  const malformed = await fetch(url + endpoint, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token },
    body: '{',
  });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error.type, 'invalid_request_error');
});
test('a full room queue rejects submission without publishing an orphan lobby message', async () => {
  const capacity = 32,
    n = db.prepare('SELECT count(*) AS n FROM messages').get().n;
  const add = db.prepare("INSERT INTO tasks(id,status) VALUES(?,'approval')");
  try {
    for (let i = 0; i < capacity; i++) add.run('test-capacity-' + i);
    const r = await post('capacity case');
    assert.equal(r.status, 429);
    assert.equal((await r.json()).error.type, 'rate_limit_error');
    assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, n);
  } finally {
    db.prepare("DELETE FROM tasks WHERE id LIKE 'test-capacity-%'").run();
  }
});
test('JSON text request waits for approval and returns only the saved final text by default', async () => {
  const r = post(
    [
      { role: 'developer', content: 'be brief' },
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'json case' }],
      },
    ],
    { instructions: 'plain', text: { format: { type: 'text' } }, store: false },
  );
  const t = await pending('json case');
  assert.equal(t.agent, 'codex');
  assert.match(t.instruction, /plain[\s\S]*be brief[\s\S]*json case/);
  terminal(t, 'done', 'final JSON', 'unrequested summary');
  const response = await r;
  assert.equal(response.status, 200);
  const out = await response.json();
  assert.equal(out.status, 'completed');
  assert.equal(out.object, 'response');
  assert.match(out.id, /^resp_/);
  assert.equal(out.instructions, 'plain');
  assert.equal(out.usage, null);
  assert.equal(out.output.length, 1);
  assert.deepEqual(out.output[0].content, [
    { type: 'output_text', text: 'final JSON', annotations: [], logprobs: [] },
  ]);
});
test('a summary request without a published summary returns only the answer', async () => {
  const r = post('no summary', { reasoning: { summary: 'auto' } });
  const t = await pending('no summary');
  terminal(t, 'done', 'visible final');
  const out = await (await r).json();
  assert.deepEqual(
    out.output.map((x) => x.type),
    ['message'],
  );
  assert.equal(out.output[0].content[0].text, 'visible final');
});
test('SSE emits public summary and a single final text delta with consistent item indexes', async () => {
  const controller = new AbortController();
  try {
    const response = await post(
      'stream case',
      { stream: true, reasoning: { summary: 'auto' } },
      token,
      endpoint,
      controller.signal,
    );
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const reader = response.body.getReader(),
      decoder = new TextDecoder();
    let s = '';
    while (!s.includes('event: response.in_progress'))
      s += decoder.decode((await reader.read()).value, { stream: true });
    assert.doesNotMatch(s, /output_text|response\.reasoning_summary/);
    const t = await pending('stream case');
    terminal(t, 'done', 'only final\nanswer', 'public notes');
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      s += decoder.decode(value, { stream: true });
    }
    const events = decode(s),
      types = events.map((e) => e.type.replace(/^response\./, ''));
    assert.deepEqual(types, [
      'created',
      'in_progress',
      'output_item.added',
      'reasoning_summary_part.added',
      'reasoning_summary_text.delta',
      'reasoning_summary_text.done',
      'reasoning_summary_part.done',
      'output_item.done',
      'output_item.added',
      'content_part.added',
      'output_text.delta',
      'output_text.done',
      'content_part.done',
      'output_item.done',
      'completed',
    ]);
    assert.deepEqual(
      events.map((e) => e.sequence_number),
      events.map((_, i) => i),
    );
    const final = events.at(-1).response;
    assert.equal(final.id, events[0].response.id);
    assert.equal(final.status, 'completed');
    assert.deepEqual(final.output, [events[7].item, events[13].item]);
    for (const e of events.filter((x) => x.item_id))
      assert.equal(e.item_id, final.output[e.output_index].id);
    assert.equal(events[4].delta, 'public notes');
    assert.equal(events[10].delta, 'only final\nanswer');
    assert.equal(final.output[0].content, undefined);
  } finally {
    controller.abort();
  }
});
test('failure, interruption and cancellation cannot masquerade as successful assistant text', async () => {
  for (const status of ['failed', 'interrupted', 'cancelled']) {
    const r = post('status ' + status, { stream: true, reasoning: { summary: 'auto' } });
    const t = await pending('status ' + status);
    terminal(t, status, 'private diagnostic', 'private reasoning');
    const events = decode(await (await r).text()),
      last = events.at(-1);
    assert.equal(last.type, 'response.failed');
    assert.equal(last.response.status, 'failed');
    assert.equal(last.response.error.code, 'server_error');
    assert.deepEqual(last.response.output, []);
    assert.doesNotMatch(JSON.stringify(events), /private diagnostic|private reasoning/);
  }
});
function rawStream(response) {
  const reader = response.body.getReader(),
    decoder = new TextDecoder();
  let frames = '';
  return {
    async until(marker) {
      while (!frames.includes(marker)) {
        const { done, value } = await reader.read();
        assert.equal(done, false, 'stream ended before emitting ' + marker);
        frames += decoder.decode(value, { stream: true });
      }
    },
    async finish() {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return frames + decoder.decode();
        frames += decoder.decode(value, { stream: true });
      }
    },
  };
}
test('Responses sends real text and opted-in summary while the task is active, then only a saved suffix', async () => {
  const signal = AbortSignal.timeout(3500);
  const response = await post(
    'early response',
    { stream: true, reasoning: { summary: 'auto' } },
    token,
    endpoint,
    signal,
  );
  const stream = rawStream(response);
  const task = await pending('early response');
  child.send({
    id: task.id,
    snapshot: { text: 'Early answer', summary: 'Short notes', revision: 1 },
  });
  await stream.until('"delta":"Early answer"');
  assert.equal(
    db.prepare('SELECT status FROM tasks WHERE id=?').get(task.id).status,
    'approval',
  );
  terminal(
    task,
    'done',
    'Early answer with final suffix.',
    'Short notes with conclusion.',
  );
  const events = decode(await stream.finish());
  assert.deepEqual(
    events
      .filter((event) => event.type === 'response.output_text.delta')
      .map((event) => event.delta),
    ['Early answer', ' with final suffix.'],
  );
  assert.deepEqual(
    events
      .filter((event) => event.type === 'response.reasoning_summary_text.delta')
      .map((event) => event.delta),
    ['Short notes', ' with conclusion.'],
  );
  assert.equal(events.at(-1).response.status, 'completed');
});
test('Chat sends real incremental text, rejects inconsistent recovery output and excludes room notices', async () => {
  const signal = AbortSignal.timeout(3500);
  const response = await post(
    undefined,
    { stream: true, messages: [{ role: 'user', content: 'early chat' }] },
    token,
    '/v1/chat/completions',
    signal,
  );
  const stream = rawStream(response);
  const task = await pending('early chat');
  child.send({ id: task.id, snapshot: { text: 'Original beginning', revision: 1 } });
  await stream.until('"content":"Original beginning"');
  child.send({ id: task.id, snapshot: { text: '', revision: 2 } });
  child.send({ id: task.id, snapshot: { text: 'Unrelated generation', revision: 2 } });
  terminal(task, 'done', 'Unrelated generation with final text');
  const frames = await stream.finish();
  assert.match(frames, /"error":/);
  assert.doesNotMatch(frames, /Unrelated|等待主持人|"finish_reason":"stop"/);
});
test('Chat drains a large preview and resumes a compatible recovery with only the missing suffix', async () => {
  const signal = AbortSignal.timeout(3500);
  const response = await post(
    undefined,
    { stream: true, messages: [{ role: 'user', content: 'compatible chat' }] },
    token,
    '/v1/chat/completions',
    signal,
  );
  const stream = rawStream(response);
  const task = await pending('compatible chat');
  const preview = 'a'.repeat(40000);
  child.send({ id: task.id, snapshot: { text: preview, revision: 1 } });
  await stream.until(preview);
  child.send({ id: task.id, snapshot: { text: '', revision: 2 } });
  terminal(task, 'done', preview + ' final tail');
  const chunks = (await stream.finish())
    .split('\n\n')
    .map((frame) => frame.replace(/^data: /, ''))
    .filter((frame) => frame.startsWith('{'))
    .map((frame) => JSON.parse(frame));
  assert.deepEqual(
    chunks.flatMap((chunk) => chunk.choices?.[0]?.delta?.content || []),
    [preview, ' final tail'],
  );
  assert.equal(chunks.at(-1).choices[0].finish_reason, 'stop');
});
test('an idle bridge deadline cancels the task and emits a failed terminal response', async () => {
  const ready = once(child, 'message');
  child.send({ fastDeadline: true });
  const [message] = await ready;
  assert.equal(message, 'deadline-ready');
  const response = await post('deadline case', { stream: true });
  const task = await pending('deadline case');
  const events = decode(await response.text());
  assert.equal(events.at(-1).type, 'response.failed');
  assert.match(events.at(-1).response.error.message, /timed out/);
  assert.equal(
    db.prepare('SELECT status FROM tasks WHERE id=?').get(task.id).status,
    'cancelled',
  );
});
test('disconnect cancels approval, chat completions still works', async () => {
  const ctl = new AbortController();
  const stream = await post(
    'disconnect case',
    { stream: true },
    token,
    endpoint,
    ctl.signal,
  );
  assert.equal(stream.status, 200);
  const t = await pending('disconnect case');
  ctl.abort();
  await until(
    () =>
      db.prepare('SELECT status FROM tasks WHERE id=?').get(t.id)?.status === 'cancelled',
  );
  const r = post(
    undefined,
    { messages: [{ role: 'user', content: 'legacy case' }] },
    token,
    '/v1/chat/completions',
  );
  terminal(await pending('legacy case'), 'done', 'legacy answer');
  const out = await (await r).json();
  assert.equal(out.choices[0].message.content, 'legacy answer');
});
test(
  'official Python client validates JSON, streams events and assembles the final response',
  { skip: !process.env.OPENAI_TEST_PYTHON, timeout: 30000 },
  async () => {
    const script = [
      'import sys,openai,httpx',
      'from pydantic import TypeAdapter',
      'from openai.types.responses import ResponseStreamEvent',
      'client=openai.OpenAI(base_url=sys.argv[1]+"/v1",api_key=sys.argv[2],timeout=10,max_retries=0,_strict_response_validation=True,http_client=httpx.Client(trust_env=False))',
      'r=client.responses.create(model="project-codex",input="SDK JSON",reasoning={"summary":"auto"})',
      'assert r.output_text=="SDK answer" and r.output[0].summary[0].text=="SDK notes"',
      'with client.responses.stream(model="project-codex",input="SDK stream",reasoning={"summary":"auto"}) as s:',
      '    events=list(s); final=s.get_final_response()',
      '    assert final.output_text=="SDK answer" and events[-1].type=="response.completed"',
      '    assert [e.delta for e in events if e.type=="response.output_text.delta"]==["SDK ","answer"]',
      'for event in client.responses.create(model="project-codex",input="SDK event types",stream=True,reasoning={"summary":"auto"}):',
      '    TypeAdapter(ResponseStreamEvent).validate_python(event.model_dump(exclude_unset=True), strict=True)',
      'chat=client.chat.completions.create(model="project-codex",messages=[{"role":"user","content":"SDK chat JSON"}])',
      'assert chat.choices[0].message.content=="SDK answer"',
      'with client.chat.completions.create(model="project-codex",messages=[{"role":"user","content":"SDK chat events"}],stream=True) as stream:',
      '    chunks=list(stream)',
      '    assert [c.choices[0].delta.content for c in chunks if c.choices[0].delta.content]==["SDK ","answer"]',
      '    assert chunks[-1].choices[0].finish_reason=="stop"',
      'print(openai.__version__)',
    ].join('\n');
    const sdk = promisify(execFile)(
      process.env.OPENAI_TEST_PYTHON,
      ['-B', '-c', script, url, token],
      { windowsHide: true, timeout: 25000 },
    );
    await Promise.all([
      sdk,
      (async () => {
        for (const marker of [
          'SDK JSON',
          'SDK stream',
          'SDK event types',
          'SDK chat JSON',
          'SDK chat events',
        ]) {
          const task = await pending(marker, 14000);
          if (marker === 'SDK stream' || marker === 'SDK chat events') {
            child.send({
              id: task.id,
              snapshot: { text: 'SDK ', summary: 'SDK notes', revision: 1 },
            });
            await delay(150);
          }
          terminal(task, 'done', 'SDK answer', 'SDK notes');
        }
      })(),
    ]);
  },
);
