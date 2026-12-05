import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require(process.env.ROOM_PLAYWRIGHT || 'playwright'));
} catch {}
const executablePath = [
  process.env.ROOM_BROWSER,
  chromium?.executablePath(),
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find((p) => p && existsSync(p));
const now = '2026-12-05T00:00:00Z';
const entry = (seq, label, kind = 'action') => ({ seq, label, kind, time: now });

for (const streaming of [true, false])
  test(
    'public activity attaches to its task and result ' +
      (streaming ? 'with push' : 'with polling only'),
    {
      skip:
        !chromium || !executablePath
          ? 'Set ROOM_PLAYWRIGHT and ROOM_BROWSER to run the isolated browser fixture'
          : false,
      timeout: 30000,
    },
    async () => {
      const browser = await chromium.launch({ executablePath, headless: true });
      try {
        const page = await browser.newPage({ serviceWorkers: 'block' }),
          errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await page.addInitScript((enabled) => {
          window.activityStreams = [];
          window.EventSource = enabled
            ? class extends EventTarget {
                constructor(url) {
                  super();
                  this.url = url;
                  this.closed = false;
                  window.activityStreams.push(this);
                }
                close() {
                  this.closed = true;
                }
                send(data, type = 'activity') {
                  this.dispatchEvent(
                    new MessageEvent(type, { data: JSON.stringify(data) }),
                  );
                }
              }
            : undefined;
        }, streaming);
        const t = {
          id: 'task',
          source: 1,
          thread: 'a',
          agent: '助手',
          status: 'running',
          activity: [entry(1, '已打开文档')],
        };
        const m = (id, thread, author, text, kind = 'chat', more = {}) => ({
          id,
          thread,
          author,
          text,
          kind,
          time: now,
          ...more,
        });
        const state = {
          me: { name: '访客', role: 'owner' },
          members: [],
          agents: [{ name: '助手', online: true }],
          threads: [
            { id: 'a', title: '讨论一' },
            { id: 'b', title: '讨论二' },
          ],
          tasks: [t],
          files: [],
          messages: [m(1, 'a', '访客', '请读文档'), m(2, 'b', '访客', '另一讨论')],
        };
        const assets = new Set([
          'index.html',
          'app.js',
          'style.css',
          'room-files.js',
          'room-format.js',
          'room-release.js',
          'room-marked.js',
        ]);
        await page.route('**/*', async (route) => {
          const p = new URL(route.request().url()).pathname,
            name = p === '/' ? 'index.html' : p.slice(1);
          if (p === '/api/state')
            return route.fulfill({
              status: state.me ? 200 : 401,
              json: state.me ? state : {},
            });
          if (p.startsWith('/api/')) return route.fulfill({ json: {} });
          if (assets.has(name))
            return route.fulfill({
              body: await readFile(new URL('../src/web/' + name, import.meta.url)),
              contentType: name.endsWith('.js')
                ? 'application/javascript'
                : name.endsWith('.css')
                  ? 'text/css'
                  : 'text/html',
            });
          return route.abort();
        });
        await page.goto('https://room.test/');
        const live = page.locator('#live-results');
        await page.waitForFunction(
          () => document.getElementById('live-results').innerText.includes('已打开文档'),
          {},
          { timeout: 3000 },
        );
        if (streaming) {
          assert.equal(
            await page.evaluate(() => activityStreams[0].url),
            '/api/activity?thread=a',
          );
          const push = { thread: 'a', task: 'task', agent: '助手', source: 1 };
          await page.evaluate((base) => {
            const s = activityStreams[0],
              send = (seq, label, override = {}) =>
                s.send({
                  ...base,
                  entry: { seq, label, time: '2026-12-05T00:00:00Z', kind: 'commentary' },
                  ...override,
                });
            send(3, '第三步');
            send(2, '第二步');
            send(3, '重复事件');
            send(4, '其他人', { agent: '其他' });
            send(4, '其他线程', { thread: 'b' });
            send(4, '错误消息', { source: 99 });
          }, push);
          await page.waitForFunction(() =>
            document.getElementById('live-results').innerText.includes('第三步'),
          );
          const visible = await live.innerText();
          assert.match(visible, /已打开文档[\s\S]*第二步[\s\S]*第三步/);
          assert.doesNotMatch(visible, /重复事件|其他人|其他线程|错误消息/);
          await page.evaluate((base) => {
            const send = (revision, text, override = {}) =>
              activityStreams[0].send(
                {
                  ...base,
                  ...override,
                  live: { text, summary: '公开实时摘要', revision, seq: revision },
                },
                'room-text',
              );
            send(1, '首次公开正文');
            send(5, '错误讨论的正文', { thread: 'b' });
            send(5, '错误源消息的正文', { source: 99 });
            send(5, '错误执行器的正文', { agent: '其他' });
            send(5, '错误任务的正文', { task: 'other' });
          }, push);
          const disclosure = live.locator('.room-answer');
          await disclosure.waitFor();
          assert.equal(await disclosure.evaluate((e) => e.open), false);
          assert.doesNotMatch(
            await live.innerText(),
            /首次公开正文|错误讨论的正文|错误源消息的正文|错误执行器的正文|错误任务的正文/,
          );
          await disclosure.locator('summary').click();
          assert.match(await disclosure.innerText(), /首次公开正文/);
          await page.evaluate((base) => {
            const send = (revision, text) =>
              activityStreams[0].send(
                {
                  ...base,
                  live: { text, summary: '公开实时摘要', revision, seq: revision },
                },
                'room-text',
              );
            send(2, '更新的公开正文');
            send(1, '过期的公开正文');
          }, push);
          await page.waitForFunction(() =>
            document
              .querySelector('#live-results .room-answer')
              ?.innerText.includes('更新的公开正文'),
          );
          assert.equal(await disclosure.evaluate((e) => e.open), true);
          assert.doesNotMatch(await disclosure.innerText(), /过期的公开正文/);
          await disclosure.locator('summary').click();
          t.live = { text: '轮询返回旧正文', summary: '', revision: 1, seq: 1 };
          await page.evaluate(() => sync());
          assert.match(await live.innerText(), /第三步/);
          assert.equal(await disclosure.evaluate((e) => e.open), false);
          assert.doesNotMatch(await disclosure.innerText(), /更新的公开正文/);
          await disclosure.locator('summary').click();
          assert.match(await disclosure.innerText(), /更新的公开正文/);
          assert.doesNotMatch(await disclosure.innerText(), /轮询返回旧正文/);
          await disclosure.locator('summary').click();
          await page.getByRole('button', { name: '讨论二', exact: true }).click();
          await page.evaluate(
            (base) =>
              activityStreams[0].send({
                ...base,
                entry: { seq: 4, label: '延迟消息', kind: 'action', time: '' },
              }),
            push,
          );
          await page.evaluate(
            (base) =>
              activityStreams[0].send(
                {
                  ...base,
                  live: { text: '旧讨论延迟正文', summary: '', revision: 3, seq: 3 },
                },
                'room-text',
              ),
            push,
          );
          assert.equal(await page.evaluate(() => activityStreams[0].closed), true);
          assert.doesNotMatch(await live.innerText(), /第三步|延迟消息/);
          assert.doesNotMatch(await live.innerText(), /旧讨论延迟正文|更新的公开正文/);
          await page.getByRole('button', { name: '讨论一', exact: true }).click();
        }
        t.activity.push(entry(4, '<img src=x onerror=alert(1)>', 'commentary'));
        await page.evaluate(() => sync());
        assert.match(await live.innerText(), /<img/);
        assert.equal(await live.locator('img').count(), 0);
        t.status = 'partial';
        t.repoDocs = 1;
        state.messages.push(
          m(3, 'a', '其他', '无关', 'result', { replyTo: 1 }),
          m(4, 'a', '助手', '**正文**', 'result', {
            replyTo: 1,
            reasoningSummary: '公开摘要',
          }),
        );
        await page.evaluate(() => sync());
        assert.equal((await live.innerText()).trim(), '');
        assert.match(await page.locator('#tasks').textContent(), /部分完成/);
        assert.match(await page.locator('#tasks').textContent(), /已准备本讨论仓库资料/);
        const answer = page.locator('[data-mid="4"]'),
          record = answer.locator('details').filter({ hasText: '处理记录' });
        assert.equal(await record.evaluate((e) => e.open), false);
        await record.locator('summary').click();
        assert.match(await record.innerText(), /已打开文档/);
        assert.equal(
          await page.locator('[data-mid="3"] details.task-activity').count(),
          0,
        );
        assert.equal(
          await answer.locator('.room-summary').evaluate((e) => e.open),
          false,
        );
        await page.locator('#draft').fill('草稿');
        state.messages.push(m(5, 'a', '访客', '新消息'));
        await page.evaluate(() => sync());
        assert.equal(await record.evaluate((e) => e.open), true);
        assert.doesNotMatch(await answer.innerText(), /正文/);
        await answer.locator('.room-answer summary').click();
        assert.equal(await answer.locator('.room-markdown strong').innerText(), '正文');
        state.me.name = '其他用户';
        state.tasks = [];
        await page.evaluate(() => sync());
        assert.equal(await answer.locator('.task-activity').count(), 0);
        assert.deepEqual(errors, []);
      } finally {
        await browser.close();
      }
    },
  );

for (const width of [1280, 390])
  test(
    'remote output persists only within its account and discussion at ' + width,
    {
      skip:
        !chromium || !executablePath
          ? 'Set ROOM_PLAYWRIGHT and ROOM_BROWSER to run the isolated browser fixture'
          : false,
      timeout: 30000,
    },
    async () => {
      const browser = await chromium.launch({ executablePath, headless: true });
      try {
        const page = await browser.newPage({
            viewport: { width, height: 850 },
            serviceWorkers: 'block',
          }),
          errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        const a = {
          id: 'r',
          agent: '远程助手',
          source: 1,
          thread: 'a',
          status: 'running',
          live: { text: '远程流式正文', summary: '公开摘要文本' },
          activity: [
            {
              ...entry(1, '正在读取资料'),
              type: 'tool.start',
              tool: 'workspace.read',
              callId: 'c',
              outcome: 'running',
              path: 'inputs/notes.txt',
            },
            {
              ...entry(2, '读取失败'),
              type: 'tool.end',
              tool: 'workspace.read',
              callId: 'c',
              outcome: 'error',
            },
            {
              ...entry(3, '已交付附件'),
              type: 'artifact',
              fileId: 'doc',
              path: 'result.txt',
              outcome: 'ok',
            },
            {
              ...entry(4, '执行器已领取任务'),
              type: 'session.start',
              outcome: 'running',
            },
            {
              ...entry(5, '远程执行器正在请求模型'),
              type: 'model.start',
              outcome: 'running',
            },
            {
              ...entry(6, '未收到结束事件'),
              type: 'tool.start',
              tool: 'workspace.read',
              callId: 'unmatched',
              outcome: 'running',
            },
          ],
        };
        const prompt = {
          id: 1,
          thread: 'a',
          kind: 'chat',
          author: '甲',
          text: '用户消息',
          time: now,
        };
        const final = {
          id: 5,
          thread: 'a',
          kind: 'result',
          author: a.agent,
          text: '远程最终正文',
          time: now,
          reasoningSummary: '公开摘要文本',
          taskId: 'r',
          replyTo: 1,
          fileIds: ['doc'],
        };
        const state = {
          me: { name: '甲', role: 'member' },
          members: [],
          threads: [
            { id: 'a', title: '一' },
            { id: 'b', title: '二' },
          ],
          agents: [{ name: a.agent, online: true }],
          files: [{ thread: 'a', id: 'doc', name: 'result.txt', size: 5 }],
          tasks: [a],
          messages: [
            prompt,
            {
              ...final,
              id: 5,
              thread: 'b',
              taskId: undefined,
              replyTo: null,
              text: '其他讨论的正文',
              fileIds: [],
            },
          ],
        };
        await page.route('**/*', async (route) => {
          const p = new URL(route.request().url()).pathname,
            name = p === '/' ? 'index.html' : p.slice(1);
          if (p === '/api/state')
            return route.fulfill({
              status: state.me ? 200 : 401,
              json: state.me ? state : {},
            });
          if (p.startsWith('/api/')) return route.fulfill({ json: {} });
          if (
            [
              'index.html',
              'app.js',
              'style.css',
              'room-files.js',
              'room-format.js',
              'room-release.js',
              'room-marked.js',
            ].includes(name)
          )
            return route.fulfill({
              body: await readFile(new URL('../src/web/' + name, import.meta.url)),
              contentType: name.endsWith('.js')
                ? 'application/javascript'
                : name.endsWith('.css')
                  ? 'text/css'
                  : 'text/html',
            });
          return route.abort();
        });
        await page.goto('https://room.test/');
        const live = page.locator('#live-results');
        await live.locator('article').waitFor();
        assert.doesNotMatch(await live.innerText(), /远程流式正文|公开摘要文本/);
        assert.match(await live.innerText(), /读取失败/);
        assert.match(await live.innerText(), /inputs\/notes\.txt/);
        assert.equal(await live.locator('li[data-outcome="running"]').count(), 3);
        const preview = live.getByRole('button', {
          name: '预览 result.txt',
          exact: true,
        });
        await preview.click();
        assert.equal(await page.locator('dialog[open] h2').innerText(), 'result.txt');
        await page.getByRole('button', { name: '关闭附件预览' }).click();
        await live.locator('.room-answer summary').click();
        await page.reload();
        await live.locator('article').waitFor();
        assert.match(await live.innerText(), /远程流式正文/);
        assert.doesNotMatch(await live.innerText(), /公开摘要文本/);
        a.status = 'done';
        state.messages.push(final);
        await page.evaluate(() => sync());
        const answer = page.locator('[data-mid="5"]');
        assert.match(await answer.innerText(), /已完成/);
        assert.match(await answer.innerText(), /远程最终正文/);
        await answer.locator('.task-activity summary').click();
        const history = answer.locator('.task-activity'),
          startRows = history
            .locator('li')
            .filter({ hasText: /执行器已领取任务|远程执行器正在请求模型/ });
        assert.equal(await startRows.count(), 2);
        assert.equal(await startRows.locator('.activity-outcome').count(), 0);
        assert.deepEqual(
          await startRows
            .locator('time')
            .evaluateAll((times) => times.map((time) => time.dateTime)),
          [new Date(now).toISOString(), new Date(now).toISOString()],
        );
        assert.equal(
          await history
            .locator('li')
            .filter({ hasText: '未收到结束事件' })
            .locator('.activity-outcome')
            .textContent(),
          '状态未知',
        );
        assert.equal(
          await history
            .locator('li')
            .filter({ hasText: '读取失败' })
            .locator('.activity-outcome')
            .textContent(),
          '失败',
        );
        await page.evaluate(() => select('b'));
        assert.doesNotMatch(await answer.innerText(), /其他讨论的正文/);
        await page.evaluate(() => select('a'));
        assert.match(await answer.innerText(), /远程最终正文/);
        state.tasks = [];
        await page.evaluate(() => sync());
        assert.match(await answer.innerText(), /远程最终正文/);
        state.tasks.push(a);
        state.me.name = '乙';
        await page.evaluate(() => sync());
        assert.doesNotMatch(await answer.innerText(), /远程最终正文|公开摘要文本/);
        await answer.getByRole('button', { name: '预览 result.txt' }).click();
        await page.getByRole('button', { name: '关闭附件预览' }).click();
        state.tasks.push({
          ...a,
          id: 'cancel',
          status: 'cancelled',
          activity: [
            { ...entry(1, '任务取消'), type: 'session.end', outcome: 'cancelled' },
          ],
        });
        await page.evaluate(() => sync());
        const source = page.locator('[data-mid="1"]');
        assert.match(await source.innerText(), /已取消/);
        state.tasks.push({
          ...a,
          id: 'failed',
          status: 'failed',
          activity: [{ ...entry(1, '检查未完成'), type: 'error', outcome: 'error' }],
        });
        state.messages.push({
          ...final,
          id: 6,
          kind: 'error',
          taskId: 'failed',
          text: '错误答复内容',
          fileIds: [],
        });
        await page.evaluate(() => sync());
        const failure = page.locator('[data-mid="6"]');
        assert.match(await failure.innerText(), /失败/);
        assert.doesNotMatch(await failure.innerText(), /错误答复内容/);
        await failure.locator('.task-activity summary').click();
        assert.match(await failure.innerText(), /检查未完成/);
        await failure.locator('.room-answer summary').click();
        assert.match(await failure.innerText(), /错误答复内容/);
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          true,
        );
        state.me = null;
        await page.evaluate(() => sync());
        assert.equal(
          await page.locator('#messages article,#live-results article').count(),
          0,
        );
        assert.deepEqual(errors, []);
      } finally {
        await browser.close();
      }
    },
  );
