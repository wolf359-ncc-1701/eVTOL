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
].find((p) => p && existsSync(p));
const opts = {
  skip:
    !chromium || !executablePath
      ? 'Set ROOM_PLAYWRIGHT and ROOM_BROWSER to run this isolated browser fixture'
      : false,
  timeout: 45000,
};
const markup =
  '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link href="/style.css" rel="stylesheet"><main class="conversation"><div class="compose-wrap"><div class="compose"><label class="sr" for="draft">消息</label><textarea id="draft"></textarea><button id="attach">附件</button></div><input type="file" id="upload" hidden multiple></div></main><script src="/room-files.js"></script>';
async function fixture(browser) {
  let failure = true;
  const requests = [],
    errors = [];
  const page = await browser.newPage({
    serviceWorkers: 'block',
    viewport: { width: 900, height: 450 },
  });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/*', async (r) => {
    const p = new URL(r.request().url()).pathname;
    if (p === '/') return r.fulfill({ contentType: 'text/html', body: markup });
    if (p === '/style.css' || p === '/room-files.js')
      return r.fulfill({
        contentType: p.endsWith('.js') ? 'text/javascript' : 'text/css',
        body: await readFile(new URL('../src/web' + p, import.meta.url)),
      });
    requests.push([p, r.request().method()]);
    if (p === '/api/compose' || p === '/api/files')
      return r.fulfill({
        status: failure ? 503 : 200,
        json: failure ? { error: 'simulated failure' } : { id: 123 },
      });
    return r.abort();
  });
  await page.goto('https://test.invalid/');
  await page.evaluate(() => {
    window.visible = 'alpha';
    window.switchTo = (id, name = 'owner') => {
      window.visible = id;
      window.roomFiles.select(id, name);
    };
    const create = URL.createObjectURL.bind(URL),
      revoke = URL.revokeObjectURL.bind(URL);
    window.tracked = { created: [], revoked: [] };
    URL.createObjectURL = (b) => {
      const url = create(b);
      tracked.created.push(url);
      return url;
    };
    URL.revokeObjectURL = (u) => {
      tracked.revoked.push(u);
      revoke(u);
    };
    roomFiles.init({ getThread: () => visible });
    switchTo('alpha');
  });
  return {
    page,
    requests,
    errors,
    allow: () => {
      failure = false;
    },
  };
}
test(
  'local file tiles show decoded image pixels, inert document cards, and accessible removal before any upload',
  opts,
  async () => {
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const { page, requests, errors } = await fixture(browser);
      await page.evaluate(async () => {
        const c = document.createElement('canvas');
        c.width = 192;
        c.height = 144;
        const cx = c.getContext('2d');
        cx.fillStyle = '#e4eced';
        cx.fillRect(0, 0, c.width, c.height);
        cx.strokeStyle = '#d4ddde';
        cx.lineWidth = 0.6;
        for (let x = 0; x < c.width; x += 12) {
          cx.beginPath();
          cx.moveTo(x, 0);
          cx.lineTo(x, c.height);
          cx.stroke();
        }
        for (let y = 0; y < c.height; y += 12) {
          cx.beginPath();
          cx.moveTo(0, y);
          cx.lineTo(c.width, y);
          cx.stroke();
        }
        const face = (color, xy) => {
          cx.fillStyle = color;
          cx.strokeStyle = '#38525a';
          cx.lineWidth = 1.4;
          cx.beginPath();
          xy.forEach(([x, y], i) => (i ? cx.lineTo(x, y) : cx.moveTo(x, y)));
          cx.closePath();
          cx.fill();
          cx.stroke();
        };
        face('#8eaaae', [
          [38, 78],
          [102, 101],
          [151, 73],
          [87, 50],
        ]);
        face('#587982', [
          [38, 78],
          [102, 101],
          [102, 111],
          [38, 88],
        ]);
        face('#3a5d67', [
          [102, 101],
          [151, 73],
          [151, 83],
          [102, 111],
        ]);
        face('#acc2c4', [
          [72, 69],
          [98, 78],
          [122, 64],
          [96, 55],
        ]);
        face('#698b94', [
          [72, 69],
          [98, 78],
          [98, 48],
          [72, 39],
        ]);
        face('#4c6d78', [
          [98, 78],
          [122, 64],
          [122, 34],
          [98, 48],
        ]);
        face('#c3d4d0', [
          [72, 39],
          [98, 48],
          [122, 34],
          [96, 25],
        ]);
        cx.fillStyle = '#be693b';
        cx.fillRect(0, 0, 1, 1);
        const blob = await new Promise((r) => c.toBlob(r, 'image/png')),
          transfer = new DataTransfer();
        transfer.items.add(new File([blob], '截图.png', { type: 'image/png' }));
        // A misleading raster MIME must never cause active document bytes to enter an image URL.
        transfer.items.add(
          new File(
            ['<svg xmlns="http://www.w3.org/2000/svg"><script>throw 1</script></svg>'],
            'drawing.png',
            { type: 'image/png' },
          ),
        );
        transfer.items.add(new File(['document'], '设计评审记录.docx'));
        transfer.items.add(
          new File(['pdf'], '加工图纸.pdf', { type: 'application/pdf' }),
        );
        document
          .getElementById('draft')
          .dispatchEvent(
            new ClipboardEvent('paste', {
              clipboardData: transfer,
              bubbles: true,
              cancelable: true,
            }),
          );
      });
      const tray = page.locator('.rf-tray'),
        tiles = tray.locator('li');
      assert.equal(await tiles.count(), 4);
      await page.waitForFunction(
        () => document.querySelector('.rf-tray img')?.naturalWidth === 192,
        {},
        { timeout: 2500 },
      );
      assert.equal(await tray.locator('img').count(), 1);
      const color = await tray.locator('img').evaluate((i) => {
        const c = document.createElement('canvas'),
          cx = c.getContext('2d');
        cx.drawImage(i, 0, 0);
        return [...cx.getImageData(0, 0, 1, 1).data];
      });
      assert.deepEqual(color, [190, 105, 59, 255]);
      assert.equal(await tiles.nth(2).getByText('DOCX', { exact: true }).count(), 1);
      assert.equal(
        await tiles.nth(3).getByText('加工图纸.pdf', { exact: true }).count(),
        1,
      );
      assert.equal(await tray.locator('iframe,object,embed,a').count(), 0);
      assert.deepEqual(requests, []);
      for (const width of [900, 360]) {
        await page.setViewportSize({ width, height: 540 });
        const { width: w, height: h } = await tiles.first().boundingBox();
        assert.ok(Math.abs(w - h) < 2 && w >= 76);
        assert.ok(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        );
      }
      await tray.getByRole('button', { name: '移除 drawing.png' }).click();
      if (process.env.ROOM_SCREENSHOTS) {
        await mkdir(process.env.ROOM_SCREENSHOTS, { recursive: true });
        for (const [width, name] of [
          [420, 'mobile'],
          [900, 'desktop'],
        ]) {
          await page.setViewportSize({ width, height: 540 });
          await page.locator('#draft').focus();
          await page
            .locator('.compose')
            .screenshot({
              path: join(
                process.env.ROOM_SCREENSHOTS,
                'attachment-tray-' + name + '.png',
              ),
            });
        }
      }
      const remove = tray.getByRole('button', { name: '移除 截图.png' });
      await remove.focus();
      await remove.press('Enter');
      assert.equal(await tiles.count(), 2);
      assert.deepEqual(
        await page.evaluate(() => tracked.revoked),
        await page.evaluate(() => tracked.created),
      );
      assert.ok(
        await tray
          .getByRole('button', { name: '移除 设计评审记录.docx' })
          .evaluate((e) => document.activeElement === e),
      );
      assert.deepEqual(requests, []);
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  },
);
test(
  'dragging JPEG, WebP and GIF shows native decodes, while a corrupt PNG retains its removable card',
  opts,
  async () => {
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const { page, requests, errors } = await fixture(browser);
      await page.evaluate(async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 2;
        canvas.height = 2;
        const t = new DataTransfer();
        for (const [ext, mime] of [
          ['jpeg', 'image/jpeg'],
          ['webp', 'image/webp'],
        ]) {
          const blob = await new Promise((ok) => canvas.toBlob(ok, mime));
          t.items.add(new File([blob], 'sample.' + ext, { type: mime }));
        }
        const gif = Uint8Array.from(
          atob('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='),
          (c) => c.charCodeAt(0),
        );
        t.items.add(new File([gif], 'one.gif', { type: 'image/gif' }));
        t.items.add(
          new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'damaged.png', {
            type: 'image/png',
          }),
        );
        document
          .querySelector('.conversation')
          .dispatchEvent(
            new DragEvent('drop', { dataTransfer: t, bubbles: true, cancelable: true }),
          );
      });
      await page.waitForFunction(
        () =>
          document.querySelectorAll('.rf-tray .rf-photo img').length === 3 &&
          tracked.revoked.length === 1,
      );
      assert.deepEqual(
        await page
          .locator('.rf-tray .rf-photo img')
          .evaluateAll((images) => images.map((i) => i.naturalWidth)),
        [2, 2, 1],
      );
      assert.equal(await page.locator('.rf-tray li').count(), 4);
      await page.getByRole('button', { name: '移除 damaged.png' }).click();
      assert.deepEqual(requests, []);
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  },
);
test(
  'staged thumbnails release URLs across thread, identity, page lifecycle, standalone and bundled upload, retaining failed previews',
  opts,
  async () => {
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const { page, requests, errors, allow } = await fixture(browser);
      const png = {
        name: 'camera.png',
        mimeType: 'image/png',
        buffer: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9kAAAAASUVORK5CYII=',
          'base64',
        ),
      };
      const stage = () => page.locator('#upload').setInputFiles(png);
      const visible = async () => {
        await page.waitForFunction(
          () => document.querySelector('.rf-tray img')?.naturalWidth > 0,
        );
        return page.locator('.rf-tray img').getAttribute('src');
      };
      const allRevoked = () =>
        page.evaluate(
          () =>
            tracked.created.length === tracked.revoked.length &&
            tracked.created.every((u) => tracked.revoked.includes(u)),
        );
      await stage();
      const first = await visible();
      await page.evaluate(() => switchTo('beta'));
      assert.ok(await allRevoked());
      assert.equal(await page.locator('.rf-tray li').count(), 0);
      await page.evaluate(() => switchTo('alpha'));
      const again = await visible();
      assert.notEqual(again, first);
      await page.evaluate(() =>
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })),
      );
      assert.ok(await allRevoked());
      await page.evaluate(() =>
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })),
      );
      const restored = await visible();
      assert.notEqual(restored, again);
      const key = await page.evaluate(() => roomFiles.selectionKey(visible));
      assert.equal(
        await page.evaluate(async () => {
          try {
            await roomFiles.sendBundle(visible, { text: 'test' });
            return false;
          } catch {
            return true;
          }
        }),
        true,
      );
      assert.equal(await page.locator('.rf-chip.failed').count(), 1);
      assert.equal(await visible(), restored);
      assert.equal(await page.evaluate(() => roomFiles.selectionKey(visible)), key);
      allow();
      await page.evaluate(() => roomFiles.sendBundle(visible, { text: 'test' }));
      assert.ok(await allRevoked());
      assert.equal(await page.locator('.rf-tray li').count(), 0);
      await stage();
      await visible();
      await page.evaluate(() => roomFiles.send(visible));
      assert.ok(await allRevoked());
      await stage();
      await visible();
      await page.evaluate(() => switchTo('', null));
      assert.ok(await allRevoked());
      assert.equal(await page.locator('.rf-tray li').count(), 0);
      await page.evaluate(() => switchTo('alpha', 'other'));
      assert.equal(await page.locator('.rf-tray li').count(), 0);
      assert.deepEqual(requests, [
        ['/api/compose', 'POST'],
        ['/api/compose', 'POST'],
        ['/api/files', 'POST'],
      ]);
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  },
);
