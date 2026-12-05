import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const serverPath = fileURLToPath(new URL('../server.mjs', import.meta.url));
const expected = new Map([
  ['verified-notes.md', '# Fixture notes\n\nIndependent notes.'],
  ['verified-record.docx', 'Independent report content.'],
]);

function wordContent(bytes) {
  for (let position = 0; bytes.readUInt32LE(position) === 0x04034b50; ) {
    const method = bytes.readUInt16LE(position + 8);
    const size = bytes.readUInt32LE(position + 18);
    const nameStart = position + 30;
    const nameEnd = nameStart + bytes.readUInt16LE(position + 26);
    const contentStart = nameEnd + bytes.readUInt16LE(position + 28);
    position = contentStart + size;
    if (bytes.toString('utf8', nameStart, nameEnd) === 'word/document.xml') {
      assert.ok([0, 8].includes(method));
      const content = bytes.subarray(contentStart, position);
      return (method === 8 ? inflateRawSync(content) : content).toString('utf8');
    }
  }
  throw Error('Downloaded DOCX must contain word/document.xml');
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function close(server) {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

async function until(read, limit, label) {
  const end = Date.now() + limit;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await pause(60);
  }
  throw Error('Timed out waiting for ' + label);
}

function reply(res, message, finishReason = 'stop') {
  res.setHeader('Content-Type', 'application/json');
  res.end(
    JSON.stringify({
      model: 'gemini-4-hydrogen',
      choices: [
        {
          message: { role: 'assistant', ...message },
          finish_reason: finishReason,
        },
      ],
    }),
  );
}

function createCall(id, filename, format, content) {
  return {
    id,
    type: 'function',
    function: {
      name: 'artifact_create',
      arguments: JSON.stringify({ filename, format, content }),
    },
  };
}

function provider() {
  const failures = [];
  const delivered = new Map();
  let finalize;
  const allowFinal = new Promise((resolve) => {
    finalize = resolve;
  });
  let receivedResults = false;
  const server = http.createServer(async (req, res) => {
    try {
      if (req.url === '/v1/models') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ data: [{ id: 'gemini-4-hydrogen' }] }));
        return;
      }
      assert.equal(req.url, '/v1/chat/completions');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { messages, tools } = JSON.parse(Buffer.concat(chunks));
      const task = messages.filter((message) => message.role === 'user').at(-1).content;
      const registered = tools.some((tool) => tool.function?.name === 'artifact_create');
      if (task.includes('ARTIFACT PLAN FIXTURE')) {
        assert.equal(registered, false, 'plan must not register artifact_create');
        return reply(res, { content: '计划包含校验内容和准备两个附件。' });
      }
      const receipts = messages.filter((message) => message.role === 'tool');
      if (task.includes('ARTIFACT INTERRUPTED FIXTURE')) {
        assert.equal(registered, true);
        if (!receipts.length) {
          return reply(
            res,
            {
              content: null,
              tool_calls: [
                createCall(
                  'new-surviving-file',
                  'survives.txt',
                  'txt',
                  'Already delivered.',
                ),
              ],
            },
            'tool_calls',
          );
        }
        assert.equal(receipts.length, 1);
        assert.equal(JSON.parse(receipts[0].content).ok, true);
        return res.writeHead(422).end();
      }
      assert.ok(task.includes('ARTIFACT EXECUTE FIXTURE'));
      assert.equal(registered, true, 'execute must register artifact_create');
      const notes = createCall(
        'new-notes',
        'verified-notes.md',
        'md',
        expected.get('verified-notes.md'),
      );
      if (!receipts.length) {
        return reply(
          res,
          {
            content: null,
            tool_calls: [
              notes,
              createCall(
                'new-record',
                'verified-record.docx',
                'docx',
                expected.get('verified-record.docx'),
              ),
              createCall(
                'reject-traversal',
                '../not-allowed.txt',
                'txt',
                'This must not be delivered.',
              ),
            ],
          },
          'tool_calls',
        );
      }
      const results = new Map(
        receipts.map((message) => [message.tool_call_id, JSON.parse(message.content)]),
      );
      assert.equal(results.get('new-notes')?.ok, true);
      assert.equal(results.get('new-record')?.ok, true);
      assert.equal(results.get('reject-traversal')?.ok, false);
      if (receipts.length === 3) {
        return reply(res, { content: null, tool_calls: [notes] }, 'tool_calls');
      }
      assert.equal(receipts.length, 4);
      const noteReceipts = receipts.filter(
        (message) => message.tool_call_id === 'new-notes',
      );
      assert.equal(noteReceipts.length, 2, 'the same call ID must get a second receipt');
      assert.deepEqual(
        JSON.parse(noteReceipts[0].content),
        JSON.parse(noteReceipts[1].content),
      );
      for (const id of ['new-notes', 'new-record']) {
        const record = results.get(id);
        assert.equal(typeof record.fileId, 'string');
        delivered.set(record.fileId, record.filename);
      }
      receivedResults = true;
      await allowFinal;
      reply(res, { content: '两个附件已交付，请从讨论中的文件卡片下载。' });
    } catch (error) {
      failures.push(
        error.code === 'ERR_ASSERTION'
          ? error.message.split('\n')[0]
          : 'fixture request failed',
      );
      res.writeHead(500).end();
    }
  });
  return { server, failures, delivered, finalize, canFinalize: () => receivedResults };
}

test(
  'another member downloads exactly two explicit artifacts before the final reply',
  { timeout: 45_000 },
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'room-artifact-tools-'));
    const data = path.join(directory, 'room');
    const fixture = provider();
    const reservation = http.createServer();
    let child, exited;
    try {
      const providerPort = await listen(fixture.server);
      const port = await listen(reservation);
      await close(reservation);
      const base = 'http://127.0.0.1:' + port;
      child = spawn(process.execPath, [serverPath], {
        cwd: directory,
        windowsHide: true,
        stdio: 'ignore',
        env: {
          ...process.env,
          COLLAB_DATA: data,
          COLLAB_NATIVE_CODEX: '0',
          COLLAB_LEGACY_TOOLS: '0',
          PORT: String(port),
          LOCAL_ROUTER_BASE_URL: 'http://127.0.0.1:' + providerPort,
          LOCAL_ROUTER_WIRE: 'chat',
          LOCAL_ROUTER_API_KEY: 'fixture-only',
        },
      });
      exited = once(child, 'exit');
      exited.catch(() => {});
      await until(
        () => {
          assert.equal(child.exitCode, null, 'room server must remain running');
          return fetch(base + '/health', { signal: AbortSignal.timeout(1000) }).then(
            (response) => response.ok,
            () => false,
          );
        },
        12_000,
        'isolated room',
      );

      const owner = (await readFile(path.join(data, 'owner.key'), 'utf8')).trim();
      const request = (token, route, payload) =>
        fetch(base + '/api/' + route, {
          method: payload ? 'POST' : 'GET',
          headers: {
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json',
          },
          ...(payload ? { body: JSON.stringify(payload) } : {}),
          signal: AbortSignal.timeout(10_000),
        });
      const api = async (token, route, payload) => {
        const response = await request(token, route, payload);
        assert.equal(response.status, 200, route);
        return response.json();
      };
      const ada = (await api(owner, 'invite', { name: 'Ada', role: 'member' })).token;
      const bo = (await api(owner, 'invite', { name: 'Bo', role: 'member' })).token;
      const thread = (
        await api(ada, 'threads', { title: 'Explicit artifact acceptance' })
      ).id;
      const queue = (text, mode) =>
        api(ada, 'messages', {
          thread,
          text: '@hydrogen ' + text,
          nonce: randomUUID(),
          options: { mode },
        });
      const terminal = ['done', 'failed', 'partial', 'interrupted', 'cancelled'];
      const stateFor = async (job) => {
        const state = await api(bo, 'state');
        return { state, task: state.tasks.find((item) => item.id === job) };
      };
      const inThread = (state) => state.files.filter((file) => file.thread === thread);

      const execute = await queue(
        'ARTIFACT EXECUTE FIXTURE. Generate two files.',
        'execute',
      );
      const running = await until(
        async () => {
          assert.deepEqual(fixture.failures, []);
          const snapshot = await stateFor(execute.job);
          assert.ok(
            !terminal.includes(snapshot.task?.status),
            'final reply must still be on hold',
          );
          return fixture.canFinalize() && snapshot;
        },
        14_000,
        'tool receipts before the model final reply',
      );
      assert.equal(running.task.status, 'running');
      const linked = running.state.messages.filter(
        (message) => message.kind === 'file' && message.replyTo === execute.id,
      );
      assert.equal(linked.length, 2, 'exactly two file cards attached to the request');
      assert.equal(
        inThread(running.state).length,
        2,
        'duplicates and rejected calls must not create extra rows',
      );
      assert.equal(
        running.state.messages.filter(
          (message) => message.kind === 'result' && message.replyTo === execute.id,
        ).length,
        0,
      );
      const activity = running.task.activity.filter(
        (event) => event.tool === 'artifact.create',
      );
      assert.deepEqual(
        activity
          .filter((event) => event.callId === 'reject-traversal')
          .map((event) => [event.type, event.outcome]),
        [
          ['tool.start', 'running'],
          ['tool.end', 'error'],
        ],
      );

      for (const card of linked) {
        const file = running.state.files.find((item) => item.id === card.fileId);
        assert.ok(expected.has(file.name));
        assert.equal(
          fixture.delivered.get(file.id),
          file.name,
          'model receipt links the file shown to members',
        );
        const artifact = activity.find(
          (event) => event.type === 'artifact' && event.fileId === file.id,
        );
        assert.ok(artifact?.callId);
        assert.deepEqual(
          activity
            .filter((event) => event.callId === artifact.callId)
            .map((event) => event.type),
          ['tool.start', 'file.write', 'artifact', 'tool.end'],
        );
        const download = await request(bo, 'files/' + file.id);
        assert.equal(download.status, 200);
        assert.match(download.headers.get('content-disposition'), /attachment/);
        if (file.name.endsWith('.docx')) {
          const xml = wordContent(Buffer.from(await download.arrayBuffer()));
          assert.match(xml, /<w:document\b/);
          assert.ok(
            xml.includes(expected.get(file.name)),
            'Word body contains the explicitly submitted document content',
          );
        } else {
          assert.equal((await download.text()).trim(), expected.get(file.name));
        }
      }
      assert.equal(
        (await stateFor(execute.job)).task.status,
        'running',
        'both downloads occurred before final',
      );
      fixture.finalize();
      const completed = await until(
        async () => {
          const snapshot = await stateFor(execute.job);
          return terminal.includes(snapshot.task?.status) && snapshot;
        },
        10_000,
        'execute task completion',
      );
      assert.equal(completed.task.status, 'done');
      assert.equal(inThread(completed.state).length, 2);
      const replies = completed.state.messages.filter(
        (message) => message.kind === 'result' && message.replyTo === execute.id,
      );
      assert.equal(replies.length, 1);
      assert.match(replies[0].text, /两个附件已交付/);

      const plan = await queue(
        'ARTIFACT PLAN FIXTURE. Plan how to generate two files.',
        'plan',
      );
      const planned = await until(
        async () => {
          const snapshot = await stateFor(plan.job);
          return terminal.includes(snapshot.task?.status) && snapshot;
        },
        10_000,
        'plan task completion',
      );
      assert.deepEqual(fixture.failures, []);
      assert.equal(planned.task.status, 'done');
      assert.equal(
        inThread(planned.state).length,
        2,
        'plan must leave the room files as they were',
      );
      assert.equal(
        planned.state.messages.filter(
          (message) => message.kind === 'file' && message.replyTo === plan.id,
        ).length,
        0,
      );

      const interrupted = await queue(
        'ARTIFACT INTERRUPTED FIXTURE. Generate a text file.',
        'execute',
      );
      const failed = await until(
        async () => {
          const snapshot = await stateFor(interrupted.job);
          return terminal.includes(snapshot.task?.status) && snapshot;
        },
        10_000,
        'provider failure following an explicit delivery',
      );
      assert.deepEqual(fixture.failures, []);
      assert.equal(
        failed.task.status,
        'partial',
        'a committed file is a partial delivery after provider failure',
      );
      const surviving = failed.state.messages.find(
        (message) => message.kind === 'file' && message.replyTo === interrupted.id,
      );
      assert.ok(
        surviving?.fileId,
        'the committed artifact must survive a later provider failure',
      );
      const download = await request(bo, 'files/' + surviving.fileId);
      assert.equal(download.status, 200);
      assert.equal((await download.text()).trim(), 'Already delivered.');
    } finally {
      fixture.finalize();
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill();
        await exited.catch(() => {});
      }
      await close(fixture.server);
      await close(reservation);
      await rm(directory, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
  },
);
