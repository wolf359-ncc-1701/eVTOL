import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-pdf-'));
process.env.COLLAB_DATA = dir;
const { db, publish, one } = await import('../src/server/store.mjs');
const { bundleContext, addPdfContext } = await import('../src/server/attachments.mjs');
after(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
const missing = path.join(dir, 'missing-executable');
process.env.COLLAB_PDFTOTEXT = missing;
const python =
  process.env.COLLAB_PDF_PYTHON ||
  path.join(
    os.homedir(),
    '.cache',
    'codex-runtimes',
    'codex-primary-runtime',
    'dependencies',
    'python',
    process.platform === 'win32' ? 'python.exe' : 'bin/python3',
  );
const available =
  spawnSync(python, ['-I', '-c', 'import pypdf,reportlab,PIL'], { windowsHide: true })
    .status === 0;
const generate = `
import os, sys
from reportlab.pdfgen.canvas import Canvas
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from reportlab.lib.utils import ImageReader
from PIL import Image
from pypdf import PdfWriter
directory=sys.argv[1]
def canvas(name): return Canvas(os.path.join(directory,name+'.pdf'))
c=canvas('text')
pdfmetrics.registerFont(UnicodeCIDFont('STSong-Light'))
c.setFont('STSong-Light',12); c.drawString(25,550,'中文附件测试'); c.showPage()
for i in range(19): c.showPage()
c.drawString(25,550,'PAGE_TWENTY_ONE_HIDDEN'); c.save()
c=canvas('scan'); c.drawImage(ImageReader(Image.new('RGB',(2,2)) ),25,25,200,200); c.save()
c=canvas('empty'); c.showPage(); c.save()
w=PdfWriter(); w.add_blank_page(width=20,height=20); w.encrypt('not-given')
with open(os.path.join(directory,'locked.pdf'),'wb') as f: w.write(f)
`;
if (available) {
  const r = spawnSync(python, ['-I', '-X', 'utf8', '-c', generate, dir], {
    windowsHide: true,
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
}
async function inspect(name, bytes, opts = {}) {
  const id = publish('general', name, bytes),
    f = one('SELECT * FROM files WHERE id=?', id);
  const ctx = { files: [f], attachmentContext: bundleContext([f]).text };
  return JSON.parse(
    (await addPdfContext(ctx, { instruction: '' }, opts)).attachmentContext,
  )[0];
}
test(
  'missing pdftotext falls back locally and preserves Chinese within the page limit',
  { skip: !available },
  async () => {
    const entry = await inspect('text.pdf', fs.readFileSync(path.join(dir, 'text.pdf')));
    assert.match(entry.text, /中文附件测试/);
    assert.doesNotMatch(entry.text, /PAGE_TWENTY_ONE_HIDDEN/);
  },
);
for (const [name, reason] of [
  ['scan', /OCR/],
  ['empty', /空白|没有文字/],
  ['locked', /密码/],
]) {
  test(
    'explains ' + name + ' PDF without inventing text',
    { skip: !available },
    async () => {
      const entry = await inspect(
        name + '.pdf',
        fs.readFileSync(path.join(dir, name + '.pdf')),
      );
      assert.match(entry.note, reason);
      assert.equal(entry.text, undefined);
    },
  );
}
test('explains missing PDF software without leaking a local path', async () => {
  const old = process.env.COLLAB_PDF_PYTHON;
  process.env.COLLAB_PDF_PYTHON = missing;
  try {
    const entry = await inspect('file.pdf', Buffer.from('%PDF-1.4\n'));
    assert.match(entry.note, /提取工具/);
    assert.equal(entry.note.includes(dir), false);
  } finally {
    if (old === undefined) delete process.env.COLLAB_PDF_PYTHON;
    else process.env.COLLAB_PDF_PYTHON = old;
  }
});
