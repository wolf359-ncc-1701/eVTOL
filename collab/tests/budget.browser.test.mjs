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

test(
  'composer output limit follows the draft, target capability and sent payload',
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
        serviceWorkers: 'block',
        viewport: { width: 1280, height: 800 },
      });
      page.setDefaultTimeout(3000);
      const errors = [],
        posted = [];
      page.on('pageerror', (e) => errors.push(e.message));
      const state = {
        me: { name: '甲', role: 'owner' },
        members: [],
        agents: ['neon', 'carbon', 'codex'].map((name) => ({ name, online: true })),
        threads: [
          { id: 'a', title: '一' },
          { id: 'b', title: '二' },
        ],
        tasks: [],
        files: [],
        messages: [],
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
        const req = route.request(),
          url = new URL(req.url()),
          path = url.pathname,
          name = path === '/' ? 'index.html' : path.slice(1);
        if (path === '/api/state') return route.fulfill({ json: state });
        if (path === '/api/tools') {
          const native = url.searchParams.get('agent') === 'codex';
          return route.fulfill({
            json: {
              models: [],
              plugins: [],
              modes: ['execute'],
              adapter: native ? 'codex' : 'provider',
              outputLimit: !native,
            },
          });
        }
        if (path === '/api/messages' && req.method() === 'POST')
          posted.push(req.postDataJSON());
        if (path.startsWith('/api/')) return route.fulfill({ json: {} });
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
      const draft = page.locator('#draft'),
        slider = page.getByRole('slider', { name: '输出上限' }),
        reset = page.getByRole('button', { name: '恢复自动' });
      const expectLimit = async (value) => {
        await slider.waitFor();
        assert.equal(await slider.getAttribute('aria-valuetext'), value);
      };
      const send = async (index) => {
        await page.locator('#send').click();
        await page.waitForFunction(() => document.querySelector('#draft').value === '');
        return posted[index];
      };
      await draft.fill('@neon 草稿');
      await expectLimit('自动');
      await slider.press('ArrowRight');
      await expectLimit('1,024 tokens');
      await slider.press('End');
      await expectLimit('32,768 tokens');
      await draft.fill('@carbon 另一个目标');
      await expectLimit('自动');
      await draft.fill('@codex 原生执行器');
      await page.getByText('当前执行器不支持设置输出上限').waitFor();
      assert.equal(await slider.count(), 0);
      await draft.fill('@neon 草稿');
      await expectLimit('32,768 tokens');
      await page.getByRole('button', { name: '二', exact: true }).click();
      await draft.fill('@neon 另一个草稿');
      await expectLimit('自动');
      await page.getByRole('button', { name: '一', exact: true }).click();
      assert.equal(await draft.inputValue(), '@neon 草稿');
      await expectLimit('32,768 tokens');
      await page.setViewportSize({ width: 360, height: 740 });
      const bounds = await slider.boundingBox();
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 360 && bounds.width >= 80);
      assert.equal((await send(0)).options.maxOutputTokens, 32768);
      await draft.fill('@neon 第二次');
      await expectLimit('自动');
      await slider.press('ArrowRight');
      await reset.click();
      await expectLimit('自动');
      assert.equal(Object.hasOwn((await send(1)).options, 'maxOutputTokens'), false);
      await draft.fill('@codex 原生发出');
      await page.getByText('当前执行器不支持设置输出上限').waitFor();
      assert.equal(Object.hasOwn((await send(2)).options, 'maxOutputTokens'), false);
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  },
);
