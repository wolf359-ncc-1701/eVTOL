import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { office } from './office-fixture.mjs';
import { codexPublicItem } from '../src/providers/codex-runner.mjs';
import { publicAnswer } from '../src/providers/public-answer.mjs';

const chatChunk = (delta, finish_reason = null) => ({
  choices: [{ index: 0, delta, finish_reason }],
});
const sseFrame = (data) =>
  'data: ' + (typeof data === 'string' ? data : JSON.stringify(data)) + '\n\n';
const readMarker = 'Apricot 927';
const privateRetryText = 'PRIVATE-SSE-RETRY-MARKER';
const publicDraft = 'Only the first paragraph was drafted.';
const configuredDisabled = new Set(
  (process.env.COLLAB_DISABLED_AGENTS || '').split(',').filter(Boolean),
);

async function retryRouter(res, p, attempt, outcome) {
  if (attempt === 1) {
    const path = p.messages.at(-1).content.match(/inputs\/[a-f0-9]{8}-notes\.txt/)[0];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(
      sseFrame(chatChunk({ content: JSON.stringify({ room_read: path }) }, 'stop')) +
        sseFrame('[DONE]'),
    );
    return;
  }
  if (attempt === 2 && outcome === 'auth') {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: privateRetryText } }));
    return;
  }
  if (attempt === 2 && outcome === 'network') {
    res.destroy();
    return;
  }
  if (attempt === 2) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (outcome === 'format') {
      res.end(sseFrame('{' + privateRetryText));
      return;
    }
    const content =
      '<think>' +
      privateRetryText +
      (outcome === 'twice-private' ? '' : '</think>' + publicDraft);
    res.write(
      sseFrame(
        chatChunk({ role: 'assistant', reasoning_content: privateRetryText, content }),
      ),
    );
    await delay(40);
    res.destroy();
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  if (outcome.startsWith('twice')) {
    res.write('{"choices":[{"message":{"reasoning_content":"' + privateRetryText);
    await delay(40);
    res.destroy();
    return;
  }
  if (outcome === 'retry-format') {
    res.end('{' + privateRetryText);
    return;
  }
  res.end(
    JSON.stringify({
      choices: [
        {
          message: { role: 'assistant', content: '# Verified notes\n\n' + readMarker },
          finish_reason: 'stop',
        },
      ],
    }),
  );
}

for (const [outcome, label] of [
  [
    'recover',
    'retries the same inference as non-stream and delivers a verified Word document',
  ],
  ['twice-private', 'fails after a second interruption with only private content'],
  [
    'twice-public',
    'marks the safe reply partial after a second interruption without a document or handoff',
  ],
  ['auth', 'does not replay an authentication failure'],
  ['network', 'does not replay a network failure before response headers'],
  ['format', 'does not replay a malformed SSE frame'],
  ['retry-format', 'does not publish the first draft after a malformed retry'],
])
  test('Hydrogen after a workspace read ' + label, () =>
    legacyFixture(
      async ({ call, token, calls, base }) => {
        const upload = await fetch(base + '/api/files?thread=general&name=notes.txt', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + token },
          body: readMarker,
        });
        assert.ok(upload.ok);
        const request = await call('messages', token, {
          thread: 'general',
          nonce: 'interrupted-doc',
          text:
            '@hydrogen 读取 notes.txt 并生成 Word 文档' +
            (outcome === 'recover' ? '' : '\n/then @neon 核对结果'),
        });
        assert.ok(request.ok);
        const { job } = await request.json();
        let state, task;
        for (let i = 0; i < 100; i++) {
          state = await (await call('state')).json();
          task = state.tasks.find((t) => t.id === job);
          if (['done', 'failed', 'partial'].includes(task?.status)) break;
          await delay(90);
        }
        const retries =
          outcome === 'recover' ||
          outcome.startsWith('twice') ||
          outcome === 'retry-format';
        assert.equal(calls.length, retries ? 3 : 2, JSON.stringify(state.messages));
        assert.ok(calls.every((c) => c.path === '/v1/chat/completions'));
        const reads = task.activity.filter(
          (e) => e.type === 'file.read' && e.tool === 'workspace.read',
        );
        assert.equal(reads.length, 1);
        assert.match(reads[0].path, /-notes\.txt$/);
        assert.ok(
          task.activity.some(
            (e) =>
              e.type === 'tool.end' && e.callId === reads[0].callId && e.outcome === 'ok',
          ),
        );
        assert.equal(calls[0].p.stream, true);
        assert.equal(calls[1].p.stream, true);
        assert.equal(calls[1].p.max_tokens, 16384);
        assert.match(calls[1].p.messages.at(-1).content, new RegExp(readMarker));
        if (retries) {
          const { stream, stream_options, ...original } = calls[1].p;
          const {
            stream: retryStream,
            stream_options: retryOptions,
            ...retry
          } = calls[2].p;
          assert.equal(Boolean(retryStream), false);
          assert.equal(retryOptions, undefined);
          assert.deepEqual(retry, original);
        }
        assert.ok(!JSON.stringify(state).includes(privateRetryText));
        const files = state.files.filter((f) => f.name.endsWith('.docx'));
        const reply = state.messages.find((m) => m.taskId === job);
        assert.ok(reply);
        if (outcome === 'recover') {
          assert.equal(task.status, 'done');
          assert.equal(files.length, 1);
          const preview = await call('preview/' + files[0].id);
          assert.ok(preview.ok);
          const { kind, text } = await preview.json();
          assert.equal(kind, 'office');
          assert.match(text, new RegExp(readMarker));
          assert.doesNotMatch(text, /room_read|PRIVATE-SSE-RETRY-MARKER/);
          assert.ok(!reply.text.includes(publicDraft));
          assert.ok(
            task.activity.some(
              (e) =>
                e.type === 'artifact' && e.fileId === files[0].id && e.outcome === 'ok',
            ),
          );
        } else {
          assert.equal(task.status, outcome === 'twice-public' ? 'partial' : 'failed');
          assert.equal(reply.text.includes(publicDraft), outcome === 'twice-public');
          assert.equal(files.length, 0);
          assert.equal(state.tasks.length, 1);
          assert.ok(
            task.activity.some(
              (e) => e.type === 'session.end' && ['error', 'partial'].includes(e.outcome),
            ),
          );
        }
      },
      { router: (res, p, attempt) => retryRouter(res, p, attempt, outcome) },
    ),
  );

test('only displayable Codex items reach chat; partial private markup is withheld', () => {
  const item = (type, text, phase) =>
    codexPublicItem({ type: 'item.completed', item: { type, text, phase } });
  assert.equal(item('reasoning', 'public summary').kind, 'summary');
  assert.equal(item('raw_reasoning', 'secret'), null);
  assert.equal(item('agent_message', 'intermediate', 'commentary'), null);
  assert.equal(item('agent_message', 'ok', 'final_answer').text, 'ok');
  for (const s of ['<th', '<think>secret', '<think>secret</thi'])
    assert.equal(publicAnswer(s, true), '');
  assert.equal(publicAnswer('<think>İ</think>**final**'), '**final**');
  assert.equal(publicAnswer('example: `<think>`'), 'example: `<think>`');
});

function legacyFixture(run, options) {
  return fixture(run, { ...options, legacy: true });
}

async function fixture(run, { real = false, answer, router, legacy = false } = {}) {
  const temp = await mkdtemp(join(tmpdir(), 'room-bundle-')),
    calls = [];
  const mock = http
    .createServer(async (req, res) => {
      let body = '';
      for await (const c of req) body += c;
      const p = JSON.parse(body);
      calls.push({ path: req.url, p });
      if (router) {
        await router(res, p, calls.length);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'resp_fixture',
          object: 'response',
          status: 'completed',
          model: p.model,
          output: [
            {
              type: 'reasoning',
              summary: [{ type: 'summary_text', text: '公开摘要' }],
              encrypted_content: 'not-for-chat',
            },
            {
              type: 'message',
              role: 'assistant',
              content: [
                {
                  type: 'output_text',
                  text: answer ? answer(p, calls.length) : '文件已读',
                },
              ],
            },
          ],
        }),
      );
    })
    .listen(0, '127.0.0.1');
  await once(mock, 'listening');
  const probe = http.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  const base = 'http://127.0.0.1:' + port,
    host = fileURLToPath(new URL('../server.mjs', import.meta.url));
  const env = {
    ...process.env,
    COLLAB_LEGACY_TOOLS: legacy ? '1' : '0',
    COLLAB_DATA: temp,
    PORT: String(port),
    ...(!real
      ? {
          LOCAL_ROUTER_BASE_URL: 'http://127.0.0.1:' + mock.address().port,
          LOCAL_ROUTER_API_KEY: 'fixture-only',
          LOCAL_ROUTER_WIRE: router ? 'chat' : 'responses',
        }
      : { LOCAL_ROUTER_BASE_URL: 'http://127.0.0.1:8045' }),
  };
  const child = spawn(process.execPath, [host], {
      env,
      stdio: 'ignore',
      windowsHide: true,
    }),
    ended = once(child, 'exit');
  try {
    let alive = false;
    for (let i = 0; !alive && i < 60; i++) {
      alive = await fetch(base + '/health').then(
        (r) => r.ok,
        () => false,
      );
      if (!alive) await delay(70);
    }
    assert.ok(alive);
    const token = (await readFile(join(temp, 'owner.key'), 'utf8')).trim();
    const call = (route, t = token, body) =>
      fetch(base + '/api/' + route, {
        headers: {
          Authorization: 'Bearer ' + t,
          ...(body && !(body instanceof FormData)
            ? { 'Content-Type': 'application/json' }
            : {}),
        },
        method: body ? 'POST' : 'GET',
        body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
      });
    const compose = (
      text,
      nonce,
      options,
      files = [
        ['示例.docx', office('docx')],
        ['mark.txt', 'moss-1736'],
      ],
    ) => {
      const form = new FormData();
      form.set('payload', JSON.stringify({ thread: 'general', text, nonce, options }));
      for (const [name, bytes] of files) form.append('files', new Blob([bytes]), name);
      return call('compose', token, form);
    };
    await run({ call, compose, token, calls, base, temp });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await ended;
    mock.closeAllConnections();
    await new Promise((r) => mock.close(r));
    await rm(temp, { recursive: true, force: true, maxRetries: 4 });
  }
}
test('one multipart composes request, plugin selection and original files, with independent file deletion and worker results', () =>
  legacyFixture(async ({ call, compose, token }) => {
    const worker = (
      await (
        await call('invite', token, { name: 'fixture-model', role: 'worker' })
      ).json()
    ).token;
    await call('worker/claim', worker, {
      capabilities: {
        models: [{ id: 'demo', efforts: ['high'] }],
        plugins: [{ id: 'reader', label: 'Reader' }],
      },
    });
    const opts = { model: 'demo', effort: 'high', plugins: ['reader'] };
    assert.equal(
      (
        await compose('@fixture-model read', 'bad', {
          ...opts,
          plugins: ['not-installed'],
        })
      ).status,
      400,
    );
    const r = await compose('@fixture-model read', 'bundle', opts);
    assert.equal(r.status, 200);
    const { id, job } = await r.json();
    assert.ok(job);
    assert.equal(
      (await (await compose('@fixture-model read', 'bundle', opts)).json()).id,
      id,
    );
    const state = async () => await (await call('state')).json();
    let s = await state();
    assert.equal(s.files.length, 2);
    assert.equal(s.messages.length, 1);
    assert.deepEqual(s.messages[0].plugins, ['reader']);
    assert.equal(s.messages[0].fileIds.length, 2);
    const t = (
      await (
        await call('worker/claim', worker, {
          capabilities: {
            models: [{ id: 'demo', efforts: ['high'] }],
            plugins: [{ id: 'reader' }],
          },
        })
      ).json()
    ).task;
    assert.equal(t.id, job);
    assert.deepEqual(t.options.plugins, ['reader']);
    assert.ok(t.files.every((f) => f.selected));
    assert.match(t.attachmentContext, /Word & text/);
    assert.match(t.attachmentContext, /moss-1736/);
    const orig = await call('worker/files/' + job + '/' + t.files[0].id, worker);
    assert.deepEqual(Buffer.from(await orig.arrayBuffer()), office('docx'));
    const json = {
      status: 'completed',
      object: 'response',
      output: [
        {
          type: 'reasoning',
          summary: [{ type: 'summary_text', text: '可公开摘要' }],
          encrypted_content: 'secret-marker',
        },
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: '结果' }],
        },
      ],
    };
    assert.equal(
      (await call('worker/finish', worker, { id: job, response: json })).status,
      200,
    );
    s = await state();
    assert.equal(s.messages[1].reasoningSummary, '可公开摘要');
    assert.equal(s.messages[1].replyTo, id);
    assert.ok(!JSON.stringify(s).includes('secret-marker'));
    assert.equal((await call('files/delete', token, { id: t.files[0].id })).status, 200);
    s = await state();
    assert.equal(s.messages[0].fileIds.length, 1);
    assert.equal(s.messages[0].text, '@fixture-model read');
    assert.equal((await call('withdraw', token, { id })).status, 200);
    assert.equal((await state()).files.length, 0);
  }));
test('local model receives a DOCX excerpt and secondary attachment in its Responses request', () =>
  legacyFixture(async ({ call, compose, calls }) => {
    assert.equal((await compose('@hydrogen read', 'local')).status, 200);
    let s;
    for (let i = 0; i < 60; i++) {
      s = await (await call('state')).json();
      if (s.messages.length === 2) break;
      await delay(100);
    }
    assert.equal(s.tasks[0].status, 'done');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, '/v1/responses');
    assert.match(calls[0].p.input, /Word & text/);
    assert.match(calls[0].p.input, /moss-1736/);
    assert.equal(s.messages[1].reasoningSummary, '公开摘要');
  }));
if (process.env.ROOM_LIVE_SMOKE === '1' && !configuredDisabled.has('hydrogen'))
  test(
    'live hydrogen sees the synthetic Word document in an isolated room',
    { timeout: 135000 },
    () =>
    fixture(
      async ({ call, compose }) => {
        const r = await compose(
          '@hydrogen 只抄写所附 Word 文档正文中的三个英文单词或符号。',
          'real-doc',
          undefined,
          [['sample.docx', office('docx')]],
        );
        assert.equal(r.status, 200);
        let s;
        for (let i = 0; i < 235; i++) {
          s = await (await call('state')).json();
          if (s.messages.length === 2) break;
          await delay(500);
        }
        assert.equal(s.tasks[0].status, 'done', s.messages[1]?.text);
        assert.match(s.messages[1].text, /Word\s*&\s*text/i);
      },
      { real: true },
    ),
  );

// A well-formed text-layer PDF with a marker absent from the request and filename.
function markerPDF() {
  const stream = 'BT /F1 14 Tf 55 730 Td (BRONZE-7394) Tj ET\n';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + 'endstream',
  ];
  let s = '%PDF-1.4\n';
  const offsets = [0];
  for (const [i, o] of objects.entries()) {
    offsets.push(s.length);
    s += i + 1 + ' 0 obj\n' + o + '\nendobj\n';
  }
  const at = s.length;
  s +=
    'xref\n0 6\n0000000000 65535 f \n' +
    offsets
      .slice(1)
      .map((n) => String(n).padStart(10, '0') + ' 00000 n \n')
      .join('');
  return Buffer.from(
    s + 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + at + '\n%%EOF\n',
  );
}
for (const real of [
  false,
  ...(process.env.ROOM_LIVE_PDF === '1' && !configuredDisabled.has('hydrogen')
    ? [true]
    : []),
])
  test(
    (real ? 'live Hydrogen' : 'mock model') + ' reads the marker from selected PDF bytes',
    { skip: real && process.env.ROOM_LIVE_PDF !== '1', timeout: 135000 },
    () =>
      fixture(
        async ({ call, compose, calls }) => {
          const r = await compose(
            '@hydrogen 请只输出所附 PDF 正文中的唯一编号。',
            'pdf-flow',
            undefined,
            [['fixture.pdf', markerPDF()]],
          );
          assert.equal(r.status, 200);
          let s;
          for (let i = 0; i < (real ? 235 : 80); i++) {
            s = await (await call('state')).json();
            if (s.messages.length === 2) break;
            await delay(real ? 500 : 100);
          }
          assert.equal(s.tasks[0].status, 'done', s.messages[1]?.text);
          assert.ok(s.tasks[0].pdfChars > 0);
          if (real) assert.match(s.messages[1].text, /BRONZE-7394/i);
          else assert.match(calls[0].p.input, /BRONZE-7394/);
        },
        { real, legacy: !real },
      ),
  );
test('a task explicitly requiring an unconnected repository explains how to connect before model inference', () =>
  fixture(async ({ call, token, calls }) => {
    const r = await call('messages', token, {
      thread: 'general',
      text: '@hydrogen 根据远端仓库，优化重写申报书立项依据',
      nonce: 'missing-repo',
    });
    assert.equal(r.status, 200);
    let s;
    for (let i = 0; i < 80; i++) {
      s = await (await call('state')).json();
      if (s.messages.length === 2) break;
      await delay(100);
    }
    assert.equal(s.tasks[0].status, 'failed');
    assert.match(s.messages[1].text, /仓库/);
    assert.match(s.messages[1].text, /连接|关联/);
    assert.equal(calls.length, 0);
  }));
test('ordinary member gets document delivery and actual activity SSE, plus a second model round reading a room file', () =>
  legacyFixture(
    async ({ call, token, calls, base }) => {
      const member = (
        await (await call('invite', token, { name: '小丰', role: 'member' })).json()
      ).token;
      const f = await fetch(base + '/api/files?thread=general&name=report.txt', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + member },
        body: 'orchard-915',
      });
      assert.ok(f.ok);
      const stream = await call('activity?thread=general', member),
        reader = stream.body.getReader();
      try {
        const r = await call('messages', member, {
          text: '@neon 根据已有资料生成 Word 文档',
          thread: 'general',
          nonce: 'member-doc',
        });
        const task = await r.json();
        assert.ok(task.job);
        let s;
        for (let i = 0; i < 90; i++) {
          s = await (await call('state', member)).json();
          if (['done', 'failed'].includes(s.tasks[0].status)) break;
          await delay(100);
        }
        const out = s.files.find((f) => f.name.endsWith('.docx'));
        assert.ok(out);
        assert.equal(s.tasks[0].owner, '小丰');
        assert.equal(s.tasks[0].status, 'done');
        assert.equal(calls.length, 2);
        const preview = await (await call('preview/' + out.id, member)).json();
        assert.match(preview.text, /orchard-915/);
        const events = s.tasks[0].activity,
          read = events.find(
            (e) =>
              e.type === 'file.read' &&
              e.tool === 'workspace.read' &&
              e.path?.endsWith('-report.txt'),
          );
        assert.ok(read?.callId);
        assert.ok(
          events.some(
            (e) =>
              e.type === 'tool.end' && e.callId === read.callId && e.outcome === 'ok',
          ),
        );
        assert.ok(
          events.some(
            (e) =>
              e.type === 'artifact' &&
              e.tool === 'artifact.create' &&
              e.fileId === out.id &&
              e.outcome === 'ok',
          ),
        );
        const decoder = new TextDecoder();
        let received = '';
        const ac = AbortSignal.timeout(3000);
        while (!received.includes('event: activity')) {
          ac.throwIfAborted();
          const { value, done } = await reader.read();
          if (done) break;
          received += decoder.decode(value);
        }
        assert.match(received, /event: activity/);
      } finally {
        await reader.cancel();
      }
    },
    {
      answer: (p, i) =>
        i === 1
          ? JSON.stringify({
              room_read: p.input.match(/inputs\/[a-f0-9]{8}-report\.txt/)[0],
            })
          : '# 参考报告\n\n文件记录为 orchard-915。',
    },
  ));
test('worker workspace tools stop at its live job and cannot read another discussion', () =>
  legacyFixture(async ({ call, token, base }) => {
    const other = (await (await call('threads', token, { title: 'other' })).json()).id;
    const w = (
      await (await call('invite', token, { role: 'worker', name: 'scope-bot' })).json()
    ).token;
    await fetch(base + '/api/files?thread=' + other + '&name=other.txt', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token },
      body: 'not-in-this-room',
    });
    await fetch(base + '/api/files?thread=general&name=local.txt', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token },
      body: 'this-room-only',
    });
    const id = (
      await (
        await call('messages', token, {
          thread: 'general',
          text: '@scope-bot read local',
          nonce: 'scope',
        })
      ).json()
    ).job;
    const t = (
      await (await call('worker/claim', w, { roomReader: 1, capabilities: {} })).json()
    ).task;
    assert.ok(
      t.workspaceContext.includes('local.txt') &&
        !t.workspaceContext.includes('other.txt'),
    );
    const lookup = (key) => call('worker/workspace', w, { id, key, op: 'read' });
    assert.equal((await lookup('../' + other + '/inputs/other.txt')).status, 404);
    const name = t.workspaceContext.match(/inputs\/[a-f0-9]{8}-local\.txt/)[0];
    assert.match((await (await lookup(name)).json()).text, /this-room-only/);
    await call('cancel', token, { id });
    assert.equal((await lookup(name)).status, 403);
  }));
test('mixed tool output never produces an attachment, success, or follow-up', () =>
  legacyFixture(
    async ({ call, token, calls }) => {
      const { job } = await (
        await call('messages', token, {
          thread: 'general',
          text: '@hydrogen 生成 Word 文档\n/then @neon 核对结果',
          nonce: 'bad-frame',
        })
      ).json();
      let s;
      for (let i = 0; i < 100; i++) {
        s = await (await call('state')).json();
        if (['done', 'failed'].includes(s.tasks.find((x) => x.id === job)?.status)) break;
        await delay(90);
      }
      assert.equal(s.tasks.find((x) => x.id === job).status, 'failed');
      assert.equal(s.files.length, 0);
      assert.equal(s.tasks.length, 1);
      assert.equal(calls.length, 2);
      assert.ok(!JSON.stringify(s).includes('PRIVATE-SYNTHETIC-TAIL'));
    },
    { answer: () => '{"room_list":"repo"}PRIVATE-SYNTHETIC-TAIL' },
  ));
test('old remote worker cannot publish a tool frame through the final-result API', () =>
  legacyFixture(async ({ call, token }) => {
    const w = (
      await (await call('invite', token, { role: 'worker', name: 'old-model' })).json()
    ).token;
    const { job } = await (
      await call('messages', token, {
        thread: 'general',
        text: '@old-model 生成 Word 文档',
        nonce: 'remote-frame',
      })
    ).json();
    await call('worker/claim', w, { capabilities: {} });
    await call('worker/finish', w, {
      id: job,
      ok: true,
      text: '{"room_list":"repo"}PRIVATE-SYNTHETIC-TAIL',
      reasoningSummary: 'PRIVATE-STALE-SUMMARY',
    });
    const s = await (await call('state')).json();
    assert.equal(s.tasks[0].status, 'failed');
    assert.equal(s.files.length, 0);
    assert.doesNotMatch(
      JSON.stringify(s),
      /PRIVATE-SYNTHETIC-TAIL|PRIVATE-STALE-SUMMARY/,
    );
  }));
test('repaired Hydrogen request reads actual bytes then delivers only the final Word text', () =>
  legacyFixture(
    async ({ call, token, calls, base }) => {
      const u = await fetch(base + '/api/files?thread=general&name=notes.txt', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token },
        body: 'Apricot 472',
      });
      assert.ok(u.ok);
      const { job } = await (
        await call('messages', token, {
          thread: 'general',
          text: '@hydrogen 生成 Word 文档，核对 notes.txt',
          nonce: 'repaired-doc',
        })
      ).json();
      let s;
      for (let i = 0; i < 100; i++) {
        s = await (await call('state')).json();
        if (['done', 'failed'].includes(s.tasks.find((x) => x.id === job)?.status)) break;
        await delay(90);
      }
      const task = s.tasks.find((x) => x.id === job);
      assert.equal(task.status, 'done');
      assert.equal(calls.length, 3);
      assert.ok(
        task.activity.some(
          (e) => e.type === 'file.read' && e.path?.endsWith('-notes.txt'),
        ),
      );
      const f = s.files.find((f) => f.name.endsWith('.docx'));
      assert.ok(f);
      const { text } = await (await call('preview/' + f.id, token)).json();
      assert.match(text, /Apricot 472/);
      assert.doesNotMatch(text, /room_read|PRIVATE-SYNTHETIC-TAIL/);
      assert.ok(!JSON.stringify(s).includes('PRIVATE-SYNTHETIC-TAIL'));
    },
    {
      answer: (p, i) => {
        if (i === 3) return '# Report\n\nVerified Apricot 472.';
        const path = p.input.match(/inputs\/[a-f0-9]{8}-notes\.txt/)[0];
        return (
          JSON.stringify({ room_read: path }) + (i === 1 ? 'PRIVATE-SYNTHETIC-TAIL' : '')
        );
      },
    },
  ));

test('native worker handshake rejects old workers and enforces scoped correlated reads', () =>
  fixture(
    async ({ call, token }) => {
      const worker = (
        await (
          await call('invite', token, { name: 'native-scope', role: 'worker' })
        ).json()
      ).token;
      const submit = async (nonce, options) =>
        (
          await (
            await call('messages', token, {
              thread: 'general',
              text: '@native-scope inspect workspace',
              nonce,
              options,
            })
          ).json()
        ).job;
      const old = await submit('old-native-worker');
      const claim = async (settings) =>
        (await (await call('worker/claim', worker, settings)).json()).task;
      assert.equal(await claim({ runtime: 2, roomReader: 1, capabilities: {} }), null);
      const state = await (await call('state')).json();
      assert.equal(state.tasks.find((t) => t.id === old).status, 'failed');
      assert.match(state.messages.find((m) => m.taskId === old).text, /执行器版本过旧/);
      const readOnlyWorker = {
        runtime: 3,
        roomReader: 1,
        nativeTools: true,
        adapter: 'model',
        capabilities: { modes: ['execute', 'plan'] },
      };
      await submit('read-only-cannot-execute');
      assert.equal(await claim(readOnlyWorker), null);
      const plan = await submit('read-only-plan', { mode: 'plan' });
      assert.equal((await claim(readOnlyWorker)).id, plan);
      assert.equal((await call('worker/artifact', worker, { id: plan })).status, 403);
      await call('worker/finish', worker, { id: plan, text: '计划已就绪。' });
      const job = await submit('current-native-worker');
      const task = await claim({
        ...readOnlyWorker,
        runtime: 4,
        artifactTools: true,
      });
      assert.equal(task.id, job);
      assert.equal(task.runtime, 4);
      const read = (op, key, callId) =>
        call('worker/workspace', worker, { id: job, op, key, callId });
      assert.equal((await read('list', '', undefined)).status, 400);
      assert.equal((await read('list', '', 'list-1')).status, 200);
      const snapshot = await (await call('state')).json();
      assert.ok(
        snapshot.tasks
          .find((t) => t.id === job)
          .activity.some(
            (e) => e.type === 'tool.end' && e.callId === 'list-1' && e.outcome === 'ok',
          ),
      );
      for (let i = 2; i <= 24; i++)
        assert.equal((await read('list', '', 'list-' + i)).status, 200);
      assert.equal((await read('list', '', 'list-25')).status, 429);
      await call('worker/finish', worker, { id: job, text: '完成' });
      assert.equal((await read('list', '', 'after-finish')).status, 403);
    },
    { legacy: false },
  ));

test('remote artifact accepts only the active worker and replays its verified receipt', () =>
  fixture(
    async ({ call, token }) => {
      const invite = async (name) =>
        (await (await call('invite', token, { name, role: 'worker' })).json()).token;
      const worker = await invite('remote-writer');
      const stranger = await invite('other-writer');
      const submit = async (nonce, options) =>
        (
          await (
            await call('messages', token, {
              thread: 'general',
              text: '@remote-writer 生成 Markdown 文档',
              nonce,
              options,
            })
          ).json()
        ).job;
      const claim = async () =>
        (
          await (
            await call('worker/claim', worker, {
              runtime: 4,
              roomReader: 1,
              nativeTools: true,
              artifactTools: true,
              liveUpdates: 1,
              adapter: 'model',
              capabilities: { modes: ['execute', 'plan'] },
            })
          ).json()
        ).task;
      await claim();
      const plan = await submit('artifact-plan', { mode: 'plan' });
      assert.equal((await claim()).id, plan);
      const payload = {
        callId: 'document-1',
        filename: 'report.md',
        format: 'md',
        content: '# Confirmed results',
      };
      const artifact = (who, id, data = payload) =>
        call('worker/artifact', who, { id, ...data });
      assert.equal((await artifact(worker, plan)).status, 403);
      await call('worker/finish', worker, { id: plan, text: '计划已就绪。' });
      const id = await submit('artifact-execute');
      const task = await claim();
      assert.equal(task.id, id);
      assert.equal(task.liveUpdates, 1);
      assert.equal((await artifact(stranger, id)).status, 403);
      assert.equal(
        (await artifact(worker, id, { ...payload, content: 'a'.repeat(2_000_000) }))
          .status,
        413,
      );
      const firstPulse = {
        id,
        seq: 1,
        events: [
          { type: 'model.start' },
          { type: 'commentary', label: 'Checking material' },
          { type: 'artifact', label: 'spoofed', fileId: 'fake' },
        ],
        live: { text: 'A public draft', summary: 'A public summary' },
      };
      const pulse = (data, who = worker) => call('worker/pulse', who, data);
      assert.equal((await pulse(firstPulse, stranger)).status, 404);
      assert.deepEqual(await (await pulse(firstPulse)).json(), {
        status: 'running',
        ack: 1,
      });
      assert.deepEqual(await (await pulse(firstPulse)).json(), {
        status: 'running',
        ack: 1,
      });
      assert.deepEqual(await (await pulse({ ...firstPulse, seq: 3 })).json(), {
        status: 'running',
        ack: 1,
      });
      const before = (await (await call('state')).json()).tasks.find((t) => t.id === id);
      assert.equal(before.live.text, 'A public draft');
      assert.equal(before.live.summary, 'A public summary');
      assert.equal(before.activity.filter((e) => e.type === 'model.start').length, 1);
      assert.equal(before.activity.filter((e) => e.type === 'commentary').length, 1);
      assert.equal(
        before.activity.some((e) => e.type === 'artifact'),
        false,
      );
      assert.deepEqual(
        await (await pulse({ id, seq: 2, events: [{ type: 'model.start' }] })).json(),
        { status: 'running', ack: 2 },
      );
      assert.equal(
        (await (await call('state')).json()).tasks.find((t) => t.id === id).live?.text ||
          '',
        '',
      );
      const responses = await Promise.all([artifact(worker, id), artifact(worker, id)]);
      assert.deepEqual(
        responses.map((r) => r.status),
        [200, 200],
      );
      const [receipt, replay] = await Promise.all(responses.map((r) => r.json()));
      assert.equal(receipt.ok, true);
      assert.ok(receipt.fileId);
      assert.equal(receipt.filename, payload.filename);
      assert.deepEqual(replay, receipt);
      assert.equal(
        (await artifact(worker, id, { ...payload, content: '# Changed' })).status,
        409,
      );
      const active = await (await call('state')).json();
      assert.equal(active.tasks.find((t) => t.id === id).status, 'running');
      assert.equal(await (await call('files/' + receipt.fileId)).text(), payload.content);
      await call('worker/finish', worker, { id, text: '交付完成。' });
      assert.equal(
        (await (await pulse({ ...firstPulse, seq: 3 })).json()).status,
        'done',
      );
      assert.equal((await artifact(worker, id)).status, 403);
      const noTool = await submit('artifact-without-tool');
      assert.equal((await claim()).id, noTool);
      await call('worker/finish', worker, { id: noTool, text: '# Chat result only' });
      const cancelled = await submit('cancelled-remote-update');
      assert.equal((await claim()).id, cancelled);
      assert.equal((await (await pulse({ ...firstPulse, id: cancelled })).json()).ack, 1);
      assert.equal((await call('cancel', token, { id: cancelled })).status, 200);
      assert.equal(
        (await (await pulse({ ...firstPulse, id: cancelled, seq: 2 })).json()).status,
        'cancelled',
      );
      const state = await (await call('state')).json();
      assert.equal(state.tasks.find((t) => t.id === id).status, 'done');
      assert.equal(state.tasks.find((t) => t.id === id).live, undefined);
      assert.equal(state.tasks.find((t) => t.id === cancelled).live, undefined);
      assert.deepEqual(
        state.files.map((f) => f.id),
        [receipt.fileId],
      );
      assert.equal(await (await call('files/' + receipt.fileId)).text(), payload.content);
      const events = state.tasks
        .find((t) => t.id === id)
        .activity.filter((e) => e.type === 'artifact');
      assert.deepEqual(
        events.map((e) => [e.fileId, e.callId]),
        [[receipt.fileId, payload.callId]],
      );
    },
    { legacy: false },
  ));

test('worker downgrade fails a queued manual output limit and still accepts automatic tasks', () =>
  legacyFixture(async ({ call, token, calls }) => {
    const name = 'budget-worker';
    const worker = (await (await call('invite', token, { name, role: 'worker' })).json())
      .token;
    const caps = {
      adapter: 'provider',
      capabilities: { models: [{ id: 'demo' }], outputLimit: true },
    };
    const legacy = { adapter: 'provider', capabilities: { models: [{ id: 'demo' }] } };
    const claim = async (settings) => {
      const response = await call('worker/claim', worker, settings);
      assert.equal(response.status, 200);
      return (await response.json()).task;
    };
    assert.equal(await claim(caps), null);
    const submit = (text, nonce, options) =>
      call('messages', token, {
        thread: 'general',
        text: '@' + name + ' ' + text,
        nonce,
        options,
      });
    const manual = await submit('first', 'supported-budget', { maxOutputTokens: 8192 });
    assert.equal(manual.status, 200, await manual.clone().text());
    const { job } = await manual.json();
    assert.equal(await claim(legacy), null);
    const state = await (await call('state')).json();
    assert.equal(state.tasks.find((task) => task.id === job)?.status, 'failed');
    assert.match(
      state.messages.find((message) => message.taskId === job)?.text,
      /执行器版本过旧/,
    );
    assert.equal(
      (await submit('second', 'legacy-budget', { maxOutputTokens: 8192 })).status,
      400,
    );
    const auto = await submit('third', 'automatic-budget', {});
    assert.equal(auto.status, 200);
    const accepted = await claim(legacy);
    assert.equal(accepted.id, (await auto.json()).job);
    assert.deepEqual(accepted.options, {});
    assert.equal(calls.length, 0);
  }));
