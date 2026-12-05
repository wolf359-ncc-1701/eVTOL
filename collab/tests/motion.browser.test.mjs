import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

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
const options = {
  skip:
    !chromium || !executablePath
      ? 'Set ROOM_PLAYWRIGHT and ROOM_BROWSER to run the offline browser fixture'
      : false,
  timeout: 30000,
};
const assets = new Set([
  'app.js',
  'index.html',
  'room-files.js',
  'room-format.js',
  'room-marked.js',
  'room-release.js',
  'style.css',
]);
const thread = 'design';
const time = '2026-12-05T08:00:00Z';
const firstParagraph = '已核对支架图纸的安装尺寸。';
const addedParagraph = '下一步复核圆角与装配空间。';
const finalParagraph = '复核完成，圆角与装配空间符合图纸要求。';
const message = (id, text, extra = {}) => ({
  id,
  thread,
  time,
  text,
  author: '设计师',
  kind: 'chat',
  ...extra,
});

async function fixture(browser, reducedMotion, width) {
  const page = await browser.newPage({
    viewport: { width, height: 840 },
    reducedMotion,
    serviceWorkers: 'block',
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.EventSource = undefined;
    window.motionCalls = [];
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (...args) {
      window.motionCalls.push(this);
      return animate.apply(this, args);
    };
  });
  const primary = {
    id: 'review',
    thread,
    source: 25,
    agent: '制图助手',
    status: 'running',
    live: { text: firstParagraph, summary: '已确认安装基准。' },
    activity: [{ seq: 1, label: '读取支架图纸', kind: 'action', time }],
  };
  const secondary = {
    id: 'materials',
    thread,
    source: 24,
    agent: '资料助手',
    status: 'running',
    live: { text: '正在查阅材料说明。' },
  };
  const state = {
    me: { name: '设计师', role: 'member' },
    members: [{ name: '设计师', role: 'member' }],
    threads: [{ id: thread, title: '支架设计复核' }],
    agents: [
      { name: primary.agent, online: true },
      { name: secondary.agent, online: true },
    ],
    messages: Array.from({ length: 25 }, (_, index) =>
      message(
        index + 1,
        index === 24
          ? '请复核支架图纸的安装尺寸、圆角与装配空间。'
          : `设计记录 ${index + 1}。核对项目图纸和装配要求。`,
      ),
    ),
    tasks: [primary, secondary],
    files: [],
  };
  let polls = 0;
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== 'https://room.test' || route.request().method() !== 'GET')
      return route.abort();
    if (url.pathname === '/api/state') {
      polls++;
      return route.fulfill({ json: state });
    }
    if (url.pathname === '/api/tools')
      return route.fulfill({ json: { modes: [], plugins: [], models: [] } });
    const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    if (!assets.has(name)) return route.abort();
    return route.fulfill({
      body: await readFile(new URL('../src/web/' + name, import.meta.url)),
      contentType: name.endsWith('.js')
        ? 'application/javascript'
        : name.endsWith('.css')
          ? 'text/css'
          : 'text/html',
    });
  });
  await page.goto('https://room.test/');
  return {
    page,
    state,
    primary,
    secondary,
    errors,
    get polls() {
      return polls;
    },
  };
}

async function capture(page, name) {
  if (!process.env.ROOM_SCREENSHOTS) return;
  await mkdir(process.env.ROOM_SCREENSHOTS, { recursive: true });
  await page.screenshot({
    path: join(process.env.ROOM_SCREENSHOTS, `motion-${name}.png`),
  });
}

for (const [reducedMotion, width] of [
  ['no-preference', 1280],
  ['reduce', 390],
]) {
  test(
    `offline chat streaming motion with ${reducedMotion} at ${width}px`,
    options,
    async () => {
      const browser = await chromium.launch({ executablePath, headless: true });
      try {
        const room = await fixture(browser, reducedMotion, width);
        const { page, state, primary, secondary, errors } = room;
        const card = page
          .locator('#live-results article')
          .filter({ hasText: primary.agent });
        const answer = card.locator('.room-answer');
        const summary = card.locator('.room-summary');
        const markdown = answer.locator('.room-markdown');
        await answer.waitFor();
        assert.equal(
          await page.evaluate(() =>
            motionCalls.some((target) => target.closest('#timeline')),
          ),
          false,
        );
        assert.equal(await answer.evaluate((element) => element.open), false);
        assert.equal(await summary.evaluate((element) => element.open), false);
        assert.doesNotMatch(await card.innerText(), /已核对支架图纸|已确认安装基准/);
        await answer.locator('summary').click();
        assert.equal(await markdown.innerText(), firstParagraph);
        const rowHandle = await card.elementHandle();
        const markdownHandle = await markdown.elementHandle();
        const paragraphHandle = await markdown.locator('p').elementHandle();

        // Exercise the real timer once with identical state.
        await page.evaluate(() => {
          window.motionCalls.length = 0;
        });
        const pollsBefore = room.polls;
        await page.waitForResponse(
          (response) => response.url() === 'https://room.test/api/state',
        );
        await page.evaluate(() => sync());
        assert.ok(room.polls > pollsBefore);
        assert.equal(await rowHandle.evaluate((element) => element.isConnected), true);
        assert.equal(
          await markdownHandle.evaluate((element) => element.isConnected),
          true,
        );
        assert.equal(
          await page.evaluate(
            () => motionCalls.filter((target) => target.closest('#timeline')).length,
          ),
          0,
        );

        secondary.live.text += ' 已找到适用牌号。';
        await page.evaluate(() => sync());
        assert.equal(await rowHandle.evaluate((element) => element.isConnected), true);
        assert.equal(
          await markdownHandle.evaluate((element) => element.isConnected),
          true,
        );
        assert.equal(
          await answer
            .locator('summary')
            .evaluate((element) => document.activeElement === element),
          true,
        );
        const secondaryAnswer = page
          .locator('#live-results article')
          .filter({ hasText: secondary.agent })
          .locator('.room-answer');
        await secondaryAnswer.locator('summary').click();
        assert.match(await secondaryAnswer.innerText(), /已找到适用牌号/);
        await secondaryAnswer.locator('summary').click();

        const timeline = page.locator('#timeline');
        await timeline.evaluate((element) => {
          element.scrollTop = 45;
        });
        const jump = page.locator('#jump-latest');
        const scrollBefore = await timeline.evaluate((element) => element.scrollTop);
        assert.equal(scrollBefore, 45);
        await page.evaluate(() => {
          window.motionCalls.length = 0;
        });
        const appendedText = ' 已登记尺寸。';
        primary.live.text += appendedText;
        await page.evaluate(() => sync());
        assert.equal(
          await paragraphHandle.evaluate((element) => element.textContent),
          firstParagraph + appendedText,
        );
        assert.deepEqual(
          await paragraphHandle.evaluate(
            (paragraph, suffix) => ({
              fullParagraphAnimated: motionCalls.some((target) =>
                target.contains(paragraph),
              ),
              suffixAnimated: motionCalls.some(
                (target) => paragraph.contains(target) && target.textContent === suffix,
              ),
            }),
            appendedText,
          ),
          {
            fullParagraphAnimated: false,
            suffixAnimated: reducedMotion === 'no-preference',
          },
        );
        await page.evaluate(() => {
          window.motionCalls.length = 0;
        });
        primary.live.text += '\n\n' + addedParagraph;
        await page.evaluate(() => sync());
        assert.equal(await answer.evaluate((element) => element.open), true);
        assert.equal(
          await markdownHandle.evaluate((element) => element.isConnected),
          true,
        );
        assert.equal(
          await paragraphHandle.evaluate((element) => element.isConnected),
          true,
        );
        assert.match(
          await markdown.innerText(),
          new RegExp(firstParagraph + '[\\s\\S]*' + addedParagraph),
        );
        const streamMotion = await paragraphHandle.evaluate((paragraph) => ({
          priorTextAnimated: motionCalls.some(
            (target) => target.contains(paragraph) || paragraph.contains(target),
          ),
          newTextAnimated: motionCalls.some(
            (target) =>
              target.closest('#live-results') &&
              target.textContent.includes('下一步复核圆角'),
          ),
        }));
        assert.equal(streamMotion.priorTextAnimated, false);
        assert.equal(streamMotion.newTextAnimated, reducedMotion === 'no-preference');
        assert.equal(
          await timeline.evaluate((element) => element.scrollTop),
          scrollBefore,
        );
        await jump.waitFor();
        await jump.click();
        await page.waitForFunction(() => {
          const pane = document.querySelector('#timeline');
          return pane.scrollHeight - pane.scrollTop - pane.clientHeight < 4;
        });
        await capture(page, width === 1280 ? 'desktop-stream' : 'mobile-stream');

        await page.evaluate(() => {
          window.motionCalls.length = 0;
        });
        primary.status = 'done';
        state.messages.push(
          message(26, finalParagraph, {
            author: primary.agent,
            kind: 'result',
            taskId: primary.id,
            replyTo: 25,
          }),
        );
        state.messages.push(message(27, '收到，进入装配复核。'));
        await page.evaluate(() => sync());
        assert.equal(await card.count(), 0);
        const final = page.locator('[data-mid="26"]');
        assert.match(await final.innerText(), /已完成/);
        assert.equal(
          await final.locator('.room-answer').evaluate((element) => element.open),
          true,
        );
        assert.equal(await final.locator('.room-markdown').innerText(), finalParagraph);
        assert.equal(
          await final.locator('.task-activity').evaluate((element) => element.open),
          false,
        );
        const arrivals = await page.evaluate(() =>
          motionCalls
            .filter((target) => target.matches('#messages article'))
            .map((target) => target.dataset.mid),
        );
        assert.deepEqual(arrivals, reducedMotion === 'no-preference' ? ['26', '27'] : []);

        if (width < 650) {
          await page.locator('#draft').fill('图纸已收到，谢谢。');
          const controls = page.locator('#tools-open,#attach,#mention,#send');
          for (const mobileWidth of [390, 320]) {
            await page.setViewportSize({ width: mobileWidth, height: 840 });
            const bounds = await controls.evaluateAll((elements) => {
              const composer = document.querySelector('#compose').getBoundingClientRect();
              return elements.map((element) => {
                const rect = element.getBoundingClientRect();
                return (
                  rect.width > 0 &&
                  rect.height > 0 &&
                  rect.left >= composer.left &&
                  rect.right <= composer.right &&
                  rect.top >= composer.top &&
                  rect.bottom <= innerHeight
                );
              });
            });
            assert.deepEqual(
              bounds,
              [true, true, true, true],
              `composer controls at ${mobileWidth}px`,
            );
            assert.equal(
              await page.evaluate(
                () => document.documentElement.scrollWidth <= innerWidth,
              ),
              true,
            );
            if (mobileWidth === 390) await capture(page, 'mobile-composer');
          }
        }
        assert.deepEqual(errors, []);
      } finally {
        await browser.close();
      }
    },
  );
}
