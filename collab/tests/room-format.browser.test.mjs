import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { readFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

// No room server or credentials are used. Fulfill every browser request from fixtures.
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
const key = 'general',
  now = '2026-12-05T08:00:00Z';
const result = [
  '**交付文件**',
  '',
  '- [支架模型](<C:/Projects/示例 部件/支架.SLDPRT>)',
  '- [使用说明](https://example.test/guide)',
  '',
  '```text',
  '+-------+',
  '|  CAD  |',
  '+-------+',
  '```',
  '',
  '请先检查 `R3` 圆角。',
].join('\n');
const row = (id, author, kind, text, more = {}) => ({
  id,
  author,
  kind,
  text,
  thread: key,
  time: now,
  ...more,
});
const browserOptions = {
  skip:
    !chromium || !executablePath
      ? 'Set ROOM_PLAYWRIGHT and ROOM_BROWSER to run the browser fixture'
      : false,
  timeout: 45000,
};
const assets = new Set([
  'index.html',
  'room-files.js',
  'room-release.js',
  'room-format.js',
  'room-marked.js',
  'style.css',
  'app.js',
]);
async function serveAsset(route, path) {
  const name = path === '/' ? 'index.html' : path.slice(1);
  if (!assets.has(name)) return false;
  await route.fulfill({
    body: await readFile(new URL('../src/web/' + name, import.meta.url)),
    contentType: name.endsWith('.js')
      ? 'application/javascript'
      : name.endsWith('.css')
        ? 'text/css'
        : 'text/html',
  });
  return true;
}

test(
  'offline room renders final and live Markdown with public summaries collapsed by default',
  browserOptions,
  async () => {
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const page = await browser.newPage({
          viewport: { width: 1340, height: 920 },
          serviceWorkers: 'block',
        }),
        errors = [],
        unexpected = [];
      page.on('pageerror', (e) => errors.push(e.message));
      const messages = [
        row(1, '访客', 'chat', '**请提供模型与说明**', {
          reasoningSummary: '人类消息字段忽略',
        }),
        row(2, '制图助手', 'result', result, {
          reasoningSummary: '已核对文件名和图示。',
        }),
        row(3, '制图助手', 'result', '核对完成。'),
      ];
      const tasks = [],
        state = {
          me: { name: '访客', role: 'member' },
          members: [{ name: '访客', role: 'member' }],
          agents: [{ name: '制图助手', online: true }],
          threads: [{ id: key, title: '支架设计复核' }],
          messages,
          tasks,
          files: [],
        };
      await page.route('**/*', async (route) => {
        const url = new URL(route.request().url()),
          p = url.pathname;
        if (url.origin === 'https://room.test' && route.request().method() === 'GET') {
          if (p === '/api/state') return route.fulfill({ json: state });
          if (p === '/api/tools')
            return route.fulfill({ json: { modes: [], plugins: [], models: [] } });
          if (await serveAsset(route, p)) return;
        }
        unexpected.push(route.request().url());
        return route.abort();
      });
      await page.goto('https://room.test/');
      const human = page.locator('[data-mid="1"]'),
        answer = page.locator('[data-mid="2"]'),
        detail = answer.locator('.room-summary'),
        body = answer.locator('.room-answer');
      await answer.waitFor();
      assert.equal(await human.locator('p').innerText(), '**请提供模型与说明**');
      assert.equal(await human.locator('details,strong').count(), 1); // author only
      assert.equal(await answer.getByText('展开回答', { exact: true }).count(), 1);
      assert.doesNotMatch(await answer.innerText(), /交付文件|已核对文件名/);
      await body.locator('summary').click();
      // Assert against the visible Markdown rendered on expansion.
      await answer.locator('li').first().waitFor({ state: 'visible' });
      assert.equal(await answer.locator('li').count(), 2);
      assert.equal(
        await answer.locator('pre code').innerText(),
        '+-------+\n|  CAD  |\n+-------+',
      );
      assert.equal(await answer.locator('a').count(), 1);
      assert.equal(
        await answer.locator('a').getAttribute('href'),
        'https://example.test/guide',
      );
      const file = answer.getByRole('button', { name: /支架模型/ });
      await file.click();
      assert.ok((await answer.innerText()).includes('C:/Projects/示例 部件/支架.SLDPRT'));
      await file.click();
      assert.equal(await detail.evaluate((e) => e.open), false);
      assert.equal(await page.locator('[data-mid="3"] .room-summary').count(), 0);
      const snap = async (name) => {
        if (process.env.ROOM_SCREENSHOTS) {
          await mkdir(process.env.ROOM_SCREENSHOTS, { recursive: true });
          await page.screenshot({
            path: join(process.env.ROOM_SCREENSHOTS, name + '.png'),
          });
        }
      };
      await snap('room-desktop');
      await detail.locator('summary').focus();
      await page.keyboard.press('Enter');
      assert.equal(await detail.evaluate((e) => e.open), true);
      messages.push(
        row(
          4,
          '制图助手',
          'result',
          '<img src=x onerror=alert(1)>\n\n![图](https://blocked.test/img) [危险](javascript:alert)',
        ),
      );
      tasks.push({
        id: 'task-live',
        thread: key,
        agent: '制图助手',
        status: 'running',
        live: { text: '**正在核对**', summary: '检查文件。' },
      });
      await page.evaluate(() => sync());
      assert.equal(
        await detail.evaluate(
          (e) => e.open && document.activeElement === e.querySelector('summary'),
        ),
        true,
      );
      const bad = page.locator('[data-mid="4"]'),
        live = page.locator('#live-results');
      await bad.locator('.room-answer summary').click();
      await bad
        .getByText(/onerror=alert/, { exact: false })
        .last()
        .waitFor({ state: 'visible' });
      assert.equal(await bad.locator('img,script,a').count(), 0);
      assert.equal(await live.locator('[data-mid]').count(), 0);
      assert.match(await live.innerText(), /正在生成/);
      assert.doesNotMatch(await live.innerText(), /正在核对|检查文件/);
      await live.locator('.room-answer summary').click();
      tasks[0].live.text = '**完成核对**';
      await page.evaluate(() => sync());
      assert.ok((await live.innerText()).includes('完成核对'));
      assert.equal(await live.locator('.room-summary').evaluate((e) => e.open), false);
      messages[3].withdrawn = true;
      messages[3].reasoningSummary = '已撤回的摘要';
      tasks[0].status = 'done';
      await page.evaluate(() => sync());
      assert.equal((await live.innerText()).trim(), '');
      assert.equal(await bad.locator('details').count(), 0);
      const warning = '这次任务将工具请求当作最终回复，交付无效。';
      messages.push(
        row(5, '制图助手', 'result', warning, {
          invalidDelivery: true,
          fileId: 'old-doc',
        }),
      );
      state.files.push({
        id: 'old-doc',
        thread: key,
        name: '旧交付.docx',
        size: 25,
        invalidDelivery: true,
      });
      await page.evaluate(() => sync());
      const old = page.locator('[data-mid="5"]');
      assert.equal(await old.locator('.invalid-delivery').innerText(), warning);
      assert.doesNotMatch(await old.innerText(), /已回复|已完成|展开回答/);
      const oldFile = old.getByRole('button', { name: '预览 旧交付.docx' });
      assert.match(await oldFile.innerText(), /历史交付无效/);
      await oldFile.click();
      const preview = page.getByRole('dialog', { name: '旧交付.docx' });
      assert.match(await preview.innerText(), /无效的历史交付/);
      assert.equal(await preview.getByRole('link', { name: /下载/ }).count(), 1);
      await preview.getByRole('button', { name: '关闭附件预览' }).click();
      await detail.locator('summary').click();
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator('#timeline').evaluate((e) => {
        e.scrollTop = 0;
      });
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      );
      await snap('room-mobile');
      assert.deepEqual(errors, []);
      assert.deepEqual(unexpected, []);
    } finally {
      await browser.close();
    }
  },
);

test(
  'offline composer retries one message containing the selected plugins, quote, text, and files',
  browserOptions,
  async () => {
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const page = await browser.newPage({ serviceWorkers: 'block' }),
        unexpected = [],
        writes = [],
        errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      const state = {
        me: { name: '设计师', role: 'owner' },
        members: [],
        agents: [{ name: 'cad', online: true }],
        tasks: [],
        threads: [{ id: key, title: '附件复核' }],
        messages: [row(1, '设计师', 'file', '原始需求', { fileId: 'initial' })],
        files: [{ id: 'initial', name: 'request.txt', thread: key, size: 5 }],
      };
      await page.route('**/*', async (route) => {
        const req = route.request(),
          u = new URL(req.url()),
          p = u.pathname;
        if (u.origin === 'https://room.test') {
          if (req.method() === 'GET') {
            if (p === '/api/state') return route.fulfill({ json: state });
            if (p === '/api/tools')
              return route.fulfill({
                json: {
                  plugins: [{ id: 'cad-tools', label: 'CAD 工具' }],
                  modes: ['execute'],
                  models: [],
                },
              });
            if (await serveAsset(route, p)) return;
          } else if (req.method() === 'POST' && p === '/api/compose') {
            const form = await new Response(req.postDataBuffer(), {
              headers: { 'content-type': req.headers()['content-type'] },
            }).formData();
            const payload = JSON.parse(form.get('payload')),
              files = await Promise.all(
                form.getAll('files').map(async (f) => [f.name, await f.text()]),
              );
            writes.push({ payload, files });
            if (writes.length === 1)
              return route.fulfill({ status: 503, json: { error: '暂时不可用' } });
            const ids = files.map((_, i) => 'added-' + i);
            state.files.push(
              ...files.map(([name], i) => ({
                id: ids[i],
                name,
                size: 12,
                thread: 'original-branch',
              })),
            );
            state.messages.push(
              row(2, '设计师', 'chat', payload.text, {
                fileIds: ids,
                fileId: ids[0],
                plugins: payload.options.plugins,
                replyTo: payload.replyTo,
              }),
            );
            return route.fulfill({ json: { id: 2, job: 'task-2' } });
          }
        }
        unexpected.push(req.method() + ' ' + req.url());
        return route.abort();
      });
      await page.goto('https://room.test/');
      await page.locator('[data-mid="1"] .msg-more').click();
      await page.getByRole('button', { name: /引用附件并回复/ }).click();
      const draft = '@cad 请结合两个附件运行复核';
      await page.locator('#draft').fill(draft);
      await page.locator('#upload').setInputFiles([
        { name: 'part.txt', mimeType: 'text/plain', buffer: Buffer.from('first') },
        { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('second') },
      ]);
      await page.locator('#tools-open').click();
      await page.getByRole('button', { name: /选择插件/ }).click();
      await page.getByRole('checkbox', { name: 'CAD 工具' }).check();
      await page.getByRole('button', { name: '完成' }).click();
      await page.locator('#modal .dialog-close button').click();
      await page.locator('#send').click();
      await page.locator('.rf-chip.failed').first().waitFor();
      assert.equal(await page.locator('#draft').inputValue(), draft);
      assert.equal(await page.locator('.rf-chip.failed').count(), 2);
      assert.match(await page.locator('#active-options').innerText(), /1 个插件/);
      await page.locator('#send').click();
      const sent = page.locator('[data-mid="2"]');
      await sent.waitFor();
      assert.equal(writes.length, 2);
      assert.deepEqual(writes[0], writes[1]);
      assert.equal(writes[0].payload.text, draft);
      assert.equal(writes[0].payload.thread, key);
      assert.equal(String(writes[0].payload.replyTo), '1');
      assert.deepEqual(writes[0].payload.options.plugins, ['cad-tools']);
      assert.ok(writes[0].payload.nonce);
      assert.deepEqual(writes[0].files, [
        ['part.txt', 'first'],
        ['notes.txt', 'second'],
      ]);
      assert.equal(await sent.locator('.rf-card').count(), 2);
      assert.equal(await sent.locator('.msg-plugins').innerText(), '插件 · cad-tools');
      assert.equal(await page.locator('#messages article').count(), 2);
      assert.equal(await page.locator('#draft').inputValue(), '');
      assert.equal(await page.locator('.rf-chip').count(), 0);
      assert.equal(await page.locator('#notice').innerText(), '已发送。');
      if (process.env.ROOM_SCREENSHOTS) {
        await mkdir(process.env.ROOM_SCREENSHOTS, { recursive: true });
        await page.screenshot({
          path: join(process.env.ROOM_SCREENSHOTS, 'room-combined.png'),
        });
      }
      assert.deepEqual(unexpected, []);
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  },
);
