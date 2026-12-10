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
].find((path) => path && existsSync(path));

test('the owner can enable a disabled agent from the room interface', {
  skip:
    !chromium || !executablePath
      ? 'Set ROOM_PLAYWRIGHT and ROOM_BROWSER to run this isolated browser fixture'
      : false,
  timeout: 30000,
}, async () => {
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(4000);
    const errors = [];
    let disabled = true;
    let submitted;
    page.on('pageerror', (error) => errors.push(error.message));
    const state = () => ({
      me: { name: '主持人', role: 'owner' },
      members: [{ name: '主持人', role: 'owner', online: true, agents: ['codex'] }],
      threads: [{ id: 'general', title: '项目大厅' }],
      agents: [{ name: 'codex', online: null }],
      agentStatuses: [
        { name: 'codex', disabled: false, builtin: true },
        { name: 'hydrogen', disabled, builtin: true },
      ],
      agentEvents: disabled
        ? [
            {
              time: '2026-12-11T00:00:00Z',
              operator: '主持人',
              agent: 'hydrogen',
              action: 'disable',
              reason: 'AGY unavailable',
            },
          ]
        : [
            {
              time: '2026-12-11T00:01:00Z',
              operator: '主持人',
              agent: 'hydrogen',
              action: 'enable',
              reason: 'Synthetic upstream recovered',
            },
          ],
      tasks: [],
      files: [],
      messages: [],
      release: { version: 'fixture' },
    });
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
      const url = new URL(route.request().url()),
        name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (url.pathname === '/api/state')
        return route.fulfill({ json: state() });
      if (url.pathname === '/api/agent-availability') {
        submitted = route.request().postDataJSON();
        disabled = false;
        return route.fulfill({
          json: {
            statuses: state().agentStatuses,
            events: state().agentEvents,
          },
        });
      }
      if (assets.has(name))
        return route.fulfill({
          contentType: name.endsWith('.js')
            ? 'text/javascript'
            : name.endsWith('.css')
              ? 'text/css'
              : 'text/html',
          body: await readFile(new URL('../src/web/' + name, import.meta.url)),
        });
      return route.abort();
    });
    await page.goto('https://room.invalid/');
    await page.locator('#agent-manage').click();
    await assert.equal(await page.locator('#modal-title').textContent(), '智能体管理');
    await page.locator('.tool-row', { hasText: '@hydrogen' }).click();
    await page.locator('#agent-availability-reason').fill('Synthetic upstream recovered');
    await page.getByRole('button', { name: '确认启用' }).click();
    await page
      .locator('.tool-row', { hasText: '@hydrogen' })
      .filter({ hasText: '已启用' })
      .waitFor();
    assert.deepEqual(submitted, {
      agent: 'hydrogen',
      enabled: true,
      reason: 'Synthetic upstream recovered',
    });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
