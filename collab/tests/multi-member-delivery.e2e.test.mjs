import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { randomBytes, createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { inflateRawSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

const exec = promisify(execFile),
  here = fileURLToPath(new URL('../', import.meta.url));
const live = process.env.ROOM_LIVE_ACCEPTANCE === '1',
  configuredDisabled = new Set(
    (process.env.COLLAB_DISABLED_AGENTS || '').split(',').filter(Boolean),
  ),
  fixtureAgents = ['hydrogen', 'neon', 'carbon', 'friend'],
  agents = live
    ? ['codex', ...fixtureAgents.filter((agent) => !configuredDisabled.has(agent))]
    : fixtureAgents;
if (live && configuredDisabled.has('hydrogen')) {
  const friendIndex = agents.indexOf('friend');
  if (friendIndex >= 0) agents.splice(friendIndex, 1);
}
const mark = (prefix) => prefix + '-' + randomBytes(6).toString('hex').toUpperCase();
const wanted = live ? agents : fixtureAgents;
// A consumer-side reader of the downloaded ZIP central directory. No room preview or writer imports.
function documentText(b) {
  const e = b.lastIndexOf(Buffer.from('504b0506', 'hex'));
  assert.ok(e >= 0, 'DOCX end of central directory');
  for (let i = 0, p = b.readUInt32LE(e + 16); i < b.readUInt16LE(e + 10); i++) {
    assert.equal(b.readUInt32LE(p), 0x02014b50);
    const len = b.readUInt16LE(p + 28),
      name = b.subarray(p + 46, p + 46 + len).toString();
    if (name === 'word/document.xml') {
      const l = b.readUInt32LE(p + 42),
        start = l + 30 + b.readUInt16LE(l + 26) + b.readUInt16LE(l + 28);
      const zipped = b.subarray(start, start + b.readUInt32LE(p + 20)),
        method = b.readUInt16LE(p + 10);
      assert.ok([0, 8].includes(method));
      const xml = (method === 8 ? inflateRawSync(zipped) : zipped).toString();
      assert.match(xml, /<w:document\b/);
      return xml.replace(/<[^>]*>/g, '');
    }
    p += 46 + len + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
  }
  throw Error('Downloaded document lacks word/document.xml');
}
async function until(check, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await pause(85);
  }
  throw Error('Timed out waiting for ' + what);
}
async function listen(s) {
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  return s.address().port;
}
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const ended = once(child, 'exit');
  if (process.platform === 'win32')
    await exec(
      path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
      ['/PID', String(child.pid), '/T', '/F'],
      { windowsHide: true, timeout: 10000 },
    ).catch(() => child.kill());
  else
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill();
    }
  await Promise.race([ended, pause(3500, undefined, { ref: false })]);
}
function fixtureModel() {
  return http.createServer(async (req, res) => {
    try {
      if (req.url === '/v1/models') {
        res.setHeader('Content-Type', 'application/json');
        return res.end(
          JSON.stringify({ data: agents.map((x) => ({ id: 'gemini-4-' + x })) }),
        );
      }
      let raw = '';
      for await (const c of req) raw += c;
      const body = JSON.parse(raw),
        responses = req.url.endsWith('responses');
      const messages = responses ? body.input : body.messages;
      const text = messages
        .filter((m) => m.role === 'user')
        .map((m) =>
          typeof m.content === 'string'
            ? m.content
            : m.content.map((c) => c.text || '').join('\n'),
        )
        .join('\n');
      const tag = [...text.matchAll(/RECORD FOR (\w+)/g)].at(-1)?.[1];
      assert.ok(tag);
      const output = (id) => {
        const message = messages.find(
          (m) =>
            (m.type === 'function_call_output' && m.call_id === id) ||
            (m.role === 'tool' && m.tool_call_id === id),
        );
        if (!message) return null;
        const result = JSON.parse(message.output ?? message.content);
        assert.equal(result.ok, true);
        return result;
      };
      const ledger = output('fixture-read')?.text;
      const checksum = tag === 'neon' ? output('fixture-check')?.text : null;
      const calls = [];
      if (!ledger) calls.push({ name: 'workspace_read', id: 'fixture-read' });
      if (tag === 'neon' && !checksum)
        calls.push({ name: 'workspace_check', id: 'fixture-check' });
      const capture = (prefix) =>
        [text, ledger]
          .join('\n')
          .match(new RegExp(tag + ' (' + prefix + '-[A-F0-9]{12})', 'i'))?.[1];
      if (!calls.length && !output('fixture-artifact')) {
        const markers = ['BOOK', 'ROOM', 'PART'].map(capture);
        assert.ok(markers.every(Boolean));
        const content = [
          ...markers,
          ...(checksum ? [JSON.parse(checksum).sha256] : []),
        ].join('\n');
        calls.push({
          name: 'artifact_create',
          id: 'fixture-artifact',
          args: {
            filename: 'verified-' + tag + '.docx',
            format: 'docx',
            content,
          },
        });
      }
      const callOutput = calls.map(({ name, id, args }) => {
        assert.ok(body.tools.some((tool) => (tool.name ?? tool.function?.name) === name));
        const encoded = JSON.stringify(args ?? { key: 'repo/ledger.txt' });
        return responses
          ? { type: 'function_call', call_id: id, name, arguments: encoded }
          : { type: 'function', id, function: { name, arguments: encoded } };
      });
      const answer = '已核对资料并上传 Word 文档。';
      await pause(220);
      res.setHeader('Content-Type', 'application/json');
      const message = calls.length
        ? { role: 'assistant', content: null, tool_calls: callOutput }
        : { role: 'assistant', content: answer };
      res.end(
        JSON.stringify(
          responses
            ? {
                id: 'fixture',
                object: 'response',
                model: body.model,
                status: 'completed',
                output: calls.length
                  ? callOutput
                  : [
                      {
                        type: 'message',
                        role: 'assistant',
                        content: [{ type: 'output_text', text: answer }],
                      },
                    ],
              }
            : {
                choices: [
                  { message, finish_reason: calls.length ? 'tool_calls' : 'stop' },
                ],
                model: body.model,
              },
        ),
      );
    } catch {
      res.writeHead(500);
      res.end();
    }
  });
}
async function monitor(base, token, thread) {
  const ctrl = new AbortController(),
    untilConnected = setTimeout(() => ctrl.abort(), 6000);
  let r;
  try {
    r = await fetch(base + '/api/activity?thread=' + thread, {
      headers: { Authorization: 'Bearer ' + token },
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(untilConnected);
  }
  assert.ok(r.ok);
  assert.match(r.headers.get('content-type'), /text\/event-stream/);
  const events = [],
    observed = new Set(),
    activeEntries = new Map(),
    checks = [];
  const read = (async () => {
    let pending = '';
    const decoder = new TextDecoder();
    try {
      for await (const chunk of r.body) {
        pending += decoder.decode(chunk, { stream: true }).replace(/\r/g, '');
        let i;
        while ((i = pending.indexOf('\n\n')) !== -1) {
          const block = pending.slice(0, i);
          pending = pending.slice(i + 2);
          if (!block.includes('event: activity')) continue;
          const packet = JSON.parse(block.match(/^data: (.+)$/m)[1]);
          events.push(packet);
          checks.push(
            fetch(base + '/api/state', {
              headers: { Authorization: 'Bearer ' + token },
              signal: AbortSignal.timeout(5000),
            })
              .then((x) => x.json())
              .then((s) => {
                const t = s.tasks.find((t) => t.id === packet.task);
                if (
                  t?.status === 'running' &&
                  !s.messages.some((m) => m.kind === 'result' && m.replyTo === t.source)
                ) {
                  observed.add(t.id);
                  if (!activeEntries.has(t.id)) activeEntries.set(t.id, []);
                  activeEntries.get(t.id).push(packet.entry);
                }
              })
              .catch(() => {}),
          );
        }
      }
    } catch (e) {
      if (!ctrl.signal.aborted) throw e;
    }
  })();
  read.catch(() => {});
  return {
    events,
    observed,
    activeEntries,
    async stop() {
      ctrl.abort();
      await read;
      await Promise.all(checks);
    },
  };
}

test(
  'multi-member delivery / ' +
    (live
      ? 'live providers, host Codex and friend process'
      : 'fixture providers and friend process'),
  { timeout: live ? 2100000 : 65000 },
  async (t) => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'room-members-e2e-')),
      data = path.join(tmp, 'room');
    const fixture = live ? null : fixtureModel(),
      children = [],
      streams = [],
      pendingJobs = new Set(),
      interrupt = new AbortController();
    const quit = () => interrupt.abort(new Error('Acceptance run interrupted'));
    process.once('SIGINT', quit);
    process.once('SIGTERM', quit);
    const launch = (file, env, args = []) => {
      const p = spawn(process.execPath, [path.join(here, file), ...args], {
        cwd: tmp,
        env,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: 'ignore',
      });
      children.push(p);
      return p;
    };
    let api,
      owner,
      sawDenied = false;
    try {
      const p = http.createServer(),
        port = await listen(p);
      await new Promise((r) => p.close(r));
      const base = 'http://127.0.0.1:' + port,
        router = live
          ? 'http://127.0.0.1:8045'
          : 'http://127.0.0.1:' + (await listen(fixture));
      const key = live
        ? process.env.LOCAL_ROUTER_API_KEY ||
          JSON.parse(
            (
              await readFile(
                path.join(
                  homedir(),
                  '.agents',
                  'skills',
                  'local-router-model',
                  'config.local.json',
                ),
                'utf8',
              )
            ).replace(/^\uFEFF/, ''),
          ).api_key
        : 'fixture-only';
      assert.ok(key);
      const env = {
        ...process.env,
        COLLAB_DATA: data,
        COLLAB_LEGACY_TOOLS: '0',
        COLLAB_NATIVE_CODEX: '0',
        PORT: String(port),
        LOCAL_ROUTER_BASE_URL: router,
        LOCAL_ROUTER_API_KEY: key,
        LOCAL_ROUTER_WIRE: live ? 'chat' : 'responses',
      };
      launch('server.mjs', env);
      await until(
        () =>
          fetch(base + '/health', { signal: AbortSignal.timeout(1000) }).then(
            (r) => r.ok,
            () => false,
          ),
        10000,
        'isolated server',
      );
      owner = (await readFile(path.join(data, 'owner.key'), 'utf8')).trim();
      const req = (who, route, opts = {}) =>
        fetch(base + '/api/' + route, {
          ...opts,
          headers: { Authorization: 'Bearer ' + who, ...opts.headers },
          signal: AbortSignal.timeout(15000),
          redirect: 'error',
        });
      const post = (who, route, body) =>
        req(who, route, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      api = async (who, route, body) => {
        const r =
          body === undefined ? await req(who, route) : await post(who, route, body);
        assert.equal(r.status, 200, route + ' ' + r.status);
        return r.json();
      };
      const a = (await api(owner, 'invite', { name: 'Ada', role: 'member' })).token,
        b = (await api(owner, 'invite', { name: 'Bo', role: 'member' })).token;
      assert.equal((await api(a, 'state')).me.role, 'member');
      assert.equal((await api(b, 'state')).me.name, 'Bo');
      assert.equal((await api(owner, 'state')).me.role, 'owner');
      assert.equal(
        (await post(a, 'invite', { name: 'extra', role: 'worker' })).status,
        403,
      );
      const friend = (
        await api(owner, 'invite', { name: 'friend', member: 'Bo', role: 'worker' })
      ).token;
      assert.equal((await req(friend, 'state')).status, 403);
      assert.equal((await req('', 'state')).status, 401);
      const thread = (await api(a, 'threads', { title: 'Acceptance work' })).id,
        side = (await api(b, 'threads', { title: 'Unrelated discussion' })).id;
      const put = async (who, tid, name, body) => {
        const r = await req(who, 'files?thread=' + tid + '&name=' + name, {
          method: 'POST',
          body,
        });
        assert.equal(r.status, 200);
        return r.json();
      };
      const other = mark('OTHER'),
        otherFile = await put(
          b,
          side,
          'shared.txt',
          wanted.map((a) => a + ' ' + other).join('\n'),
        );
      const values = Object.fromEntries(
        wanted.map((agent) => [agent, [mark('BOOK'), mark('ROOM'), mark('PART')]]),
      );
      const lines = (i) =>
        wanted.map((agent) => agent + ' ' + values[agent][i]).join('\n');
      const repo = path.join(data, 'projects', thread, 'repo');
      await mkdir(repo, { recursive: true });
      const gitEnv = {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        SystemDrive: process.env.SystemDrive,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: path.join(tmp, 'empty.gitconfig'),
        GIT_ALLOW_PROTOCOL: '',
        GIT_TERMINAL_PROMPT: '0',
      };
      const git = async (...args) =>
        (
          await exec(
            'git',
            [
              '-c',
              'user.name=Synthetic fixture',
              '-c',
              'user.email=fixture@example.invalid',
              '-c',
              'commit.gpgsign=false',
              '-c',
              'core.hooksPath=' + path.join(tmp, 'disabled-hooks'),
              ...args,
            ],
            { cwd: repo, env: gitEnv, windowsHide: true, timeout: 12000 },
          )
        ).stdout.trim();
      // Keep the values outside the introductory excerpt. Reading the real file returns its footer.
      const heading =
        'RECORD index for ' +
        wanted.join(' ') +
        ' | workspace.read repo/ledger.txt shared.txt current.txt Word docx.\n';
      const ledger = heading.repeat(4) + 'Archive item.\n'.repeat(250) + lines(0);
      await git('init', '-b', 'fixture');
      await writeFile(path.join(repo, 'ledger.txt'), ledger);
      await git('add', 'ledger.txt');
      await git('commit', '-m', 'Synthetic acceptance ledger');
      const sha = await git('rev-parse', 'HEAD');
      const db = new DatabaseSync(path.join(data, 'room.sqlite'));
      try {
        db.prepare('INSERT INTO repositories VALUES(?,?,?,?)').run(
          thread,
          'https://github.com/fixture-unused/fixture.git',
          'fixture',
          sha,
        );
      } finally {
        db.close();
      }
      const shared = await put(owner, thread, 'shared.txt', lines(1));
      assert.equal((await post(a, 'files/delete', { id: shared.id })).status, 403);
      const watch = await monitor(base, b, thread);
      streams.push(watch);
      const unrelated = await monitor(base, a, side);
      streams.push(unrelated);
      for (const agent of wanted)
        await t.test(agent, async (st) => {
          interrupt.signal.throwIfAborted();
          const started = Date.now(),
            who =
              agent === 'codex' || agent === 'neon' ? a : agent === 'carbon' ? owner : b;
          const requester =
            who === a ? 'Ada' : who === b ? 'Bo' : (await api(owner, 'state')).me.name;
          const wantsCheck = !live && agent === 'neon';
          const instruction =
            '@' +
            agent +
            ' 生成 Word 文档。RECORD FOR ' +
            agent +
            '。先实际调用 workspace_read 打开 repo/ledger.txt；即使摘录已有也要核实原文。再核对本讨论的 shared.txt 以及本条所附 current.txt。每份文件只抄写行首为 ' +
            agent +
            ' 的一个编号。调用 artifact_create，filename 为 verified-' +
            agent +
            '.docx，format 为 docx，content 写三个完整编号，每行一个。收到工具回执后用自然语言确认已交付。' +
            (wantsCheck
              ? '请同时用 workspace_check 核验 repo/ledger.txt 并在文档的末行抄写 SHA-256。'
              : '');
          const options =
            live && agent === 'carbon'
              ? { model: 'gemini-4-carbon', effort: 'low' }
              : agent === 'hydrogen'
                ? { maxOutputTokens: 16384 }
                : undefined;
          const f = new FormData();
          f.set(
            'payload',
            JSON.stringify({
              thread,
              text: instruction,
              nonce: mark('dispatch'),
              options,
            }),
          );
          f.append('files', new Blob([agent + ' ' + values[agent][2]]), 'current.txt');
          const posted = await req(who, 'compose', { method: 'POST', body: f });
          assert.equal(posted.status, 200);
          const { job, id } = await posted.json();
          assert.ok(job && id);
          pendingJobs.add(job);
          try {
            if (agent === 'codex') {
              assert.equal(
                (await api(b, 'state')).tasks.find((t) => t.id === job).status,
                'approval',
              );
              assert.equal((await post(who, 'approve', { id: job })).status, 403);
              assert.equal((await post(b, 'cancel', { id: job })).status, 403);
              await api(owner, 'approve', { id: job });
            }
            if (agent === 'friend')
              launch(
                'worker.mjs',
                {
                  ...env,
                  WORKER_ROOM: base,
                  WORKER_TOKEN: friend,
                  WORKER_MODE: 'model',
                  WORKER_MODEL: live ? 'gemini-4-hydrogen-low' : 'gemini-4-hydrogen',
                  WORKER_MODEL_BASE: router,
                  WORKER_MODEL_WIRE: live ? 'chat' : 'responses',
                  WORKER_MODEL_KEY: key,
                },
                ['--once'],
              );
            const s = await until(
              async () => {
                interrupt.signal.throwIfAborted();
                const s = await api(who, 'state'),
                  task = s.tasks.find((t) => t.id === job);
                if (task?.status === 'running' && agent === 'friend' && !sawDenied) {
                  assert.equal(
                    (await req(friend, 'worker/files/' + job + '/' + otherFile.id))
                      .status,
                    404,
                  );
                  const cross = await post(friend, 'worker/workspace', {
                    id: job,
                    op: 'read',
                    callId: 'forbidden-read',
                    key: 'inputs/' + otherFile.id.slice(0, 8) + '-shared.txt',
                  });
                  assert.ok([403, 404].includes(cross.status));
                  if (cross.status === 404) {
                    const check = await post(friend, 'worker/workspace', {
                      id: job,
                      op: 'check',
                      callId: 'forbidden-check',
                      key: 'inputs/' + otherFile.id.slice(0, 8) + '-shared.txt',
                    });
                    assert.equal(check.status, 404);
                    sawDenied = true;
                  }
                }
                return (
                  ['done', 'failed', 'partial', 'interrupted', 'cancelled'].includes(
                    task?.status,
                  ) && s
                );
              },
              live ? 380000 : 12000,
              agent + ' completion',
            );
            const task = s.tasks.find((t) => t.id === job),
              reply = s.messages.find(
                (m) => m.replyTo === id && ['result', 'error'].includes(m.kind),
              );
            assert.equal(
              task.status,
              'done',
              agent + ' ' + (reply?.text || task.status).slice(0, 300),
            );
            assert.equal(task.owner, requester);
            assert.equal(task.agent, agent);
            if (agent === 'hydrogen') assert.equal(task.options.maxOutputTokens, 16384);
            assert.equal(task.thread, thread);
            assert.equal(task.source, id);
            assert.equal(reply.author, agent);
            if (!live) assert.equal(reply.text, '已核对资料并上传 Word 文档。');
            assert.equal(s.messages.find((m) => m.id === id).fileIds.length, 1);
            assert.ok(
              watch.observed.has(job),
              agent + ' SSE must arrive while the task is running and before its reply',
            );
            await until(
              () =>
                watch.events.some(
                  (e) => e.task === job && e.entry.type === 'session.end',
                ),
              2500,
              'terminal SSE',
            );
            const events = watch.events.filter((e) => e.task === job);
            assert.ok(
              events.every(
                (e, i) =>
                  e.thread === thread &&
                  e.agent === agent &&
                  e.source === id &&
                  (!i || events[i - 1].entry.seq < e.entry.seq),
              ),
            );
            const fs = s.messages
              .filter((m) => m.kind === 'file' && m.author === agent && m.replyTo === id)
              .map((m) => s.files.find((f) => f.id === m.fileId))
              .filter((f) => f && /\.docx$/i.test(f.name));
            assert.equal(fs.length, 1, 'one linked Word file');
            assert.equal(fs[0].name, 'verified-' + agent + '.docx');
            const bytes = await req(who === a ? b : a, 'files/' + fs[0].id);
            assert.equal(bytes.status, 200);
            assert.match(bytes.headers.get('content-disposition'), /attachment/i);
            const result = documentText(Buffer.from(await bytes.arrayBuffer()));
            for (const v of values[agent])
              assert.ok(
                result.includes(v),
                agent + ' missing ' + v.split('-')[0] + ' marker',
              );
            const entries = events.map((e) => e.entry),
              active = watch.activeEntries.get(job) || [];
            for (const type of ['session.start', 'model.start', 'session.end'])
              assert.ok(
                entries.some((e) => e.type === type),
                agent + ' missing ' + type,
              );
            assert.ok(
              entries.some((e) => e.type === 'artifact' && e.fileId === fs[0].id),
            );
            assert.ok(entries.some((e) => e.type === 'file.write' && e.outcome === 'ok'));
            const read = entries.find(
              (e) =>
                e.type === 'file.read' &&
                e.tool === 'workspace.read' &&
                e.path === 'repo/ledger.txt' &&
                e.outcome === 'ok',
            );
            assert.ok(read, agent + ' actual repository tool read');
            for (const type of ['tool.start', 'tool.end'])
              assert.ok(
                entries.some(
                  (e) =>
                    e.type === type &&
                    e.callId === read.callId &&
                    e.tool === 'workspace.read',
                ),
              );
            assert.ok(
              active.some((e) => e.type === 'model.start' || e.type === 'tool.start'),
              'observable work started before task completion',
            );
            if (wantsCheck) {
              assert.ok(
                result.includes(
                  createHash('sha256').update(ledger, 'utf8').digest('hex'),
                ),
                'independent committed-text checksum',
              );
              const command = active.find(
                (e) =>
                  e.type === 'command' &&
                  e.tool === 'workspace.check' &&
                  e.path === 'repo/ledger.txt' &&
                  e.outcome === 'ok',
              );
              assert.ok(command?.callId, 'observed running checksum command');
              for (const type of ['tool.start', 'tool.end'])
                assert.ok(
                  entries.some((e) => e.type === type && e.callId === command.callId),
                );
            }
            assert.ok(!result.includes(other));
            assert.ok(
              !Object.entries(values).some(
                ([a, vs]) => a !== agent && vs.some((v) => result.includes(v)),
              ),
            );
            assert.equal(unrelated.events.length, 0, 'cross-discussion SSE');
            if (agent === 'friend') {
              assert.ok(sawDenied);
              assert.equal(
                (
                  await post(friend, 'worker/workspace', {
                    id: job,
                    op: 'read',
                    key: 'repo/ledger.txt',
                  })
                ).status,
                403,
              );
            }
            if (agent === 'hydrogen') {
              const receipt = await api(who, 'messages', {
                thread,
                nonce: mark('receipt'),
                text: '@hydrogen 你的交付文件呢',
                replyTo: id,
              });
              const snapshot = await until(
                async () => {
                  const state = await api(who, 'state');
                  return state.messages.some((m) => m.taskId === receipt.job) && state;
                },
                10000,
                'member delivery receipt',
              );
              assert.deepEqual(
                snapshot.messages.find((m) => m.taskId === receipt.job).fileIds,
                [fs[0].id],
              );
              assert.ok(
                !snapshot.tasks
                  .find((t) => t.id === receipt.job)
                  .activity.some((e) => e.type === 'model.start'),
              );
            }
            st.diagnostic(
              requester +
                ' → @' +
                agent +
                ' | ' +
                events.length +
                ' live events | verified downloaded DOCX | ' +
                ((Date.now() - started) / 1000).toFixed(1) +
                's',
            );
          } finally {
            await api(owner, 'cancel', { id: job }).catch(() => {});
            pendingJobs.delete(job);
          }
        });
    } finally {
      if (owner && api)
        await Promise.all(
          [...pendingJobs].map((id) => api(owner, 'cancel', { id }).catch(() => {})),
        );
      try {
        await Promise.all(streams.map((s) => s.stop()));
      } finally {
        for (const p of children.reverse()) await stop(p);
        if (fixture?.listening) {
          fixture.closeAllConnections();
          await new Promise((r) => fixture.close(r));
        }
        await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
        process.off('SIGINT', quit);
        process.off('SIGTERM', quit);
      }
    }
  },
);
