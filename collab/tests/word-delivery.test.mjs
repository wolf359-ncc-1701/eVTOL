import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { makeWordDelivery, wantsWord } from '../src/runtime/word-delivery.mjs';

test('detects requests to deliver a Word document without mistaking inputs for outputs', () => {
  for (const s of [
    '把这些分析整理成一份可下载的 Word 文档',
    '请为我生成一份.docx文件',
    '把中文摘要导出为 Word',
    '请用 Word 格式输出报告',
    '生成中文版的Word报告',
    'Generate a Word document from this outline',
    'Save this as a .docx file',
    '请给我一个 Word 文件',
    '输出 analysis.docx',
  ])
    assert.ok(wantsWord(s), s);
  for (const s of [
    '请总结 Word 文档',
    '不要生成 Word 文件，只回复正文',
    '如何生成 Word 文档？',
    '帮我写一份报告，参考附上的 Word 文档',
    'generate a summary of the attached Word document',
    'Explain how to create a Word document',
    'export word counts as CSV',
    'Export a Word document to PDF',
    '请将 Word 文件转成 PDF',
    'Read sample.docx',
    'What is Word?',
  ])
    assert.equal(wantsWord(s), false, s);
});

test('does not package empty, failed, oversized, or known truncated output', () => {
  for (const s of [
    '',
    '  ',
    '<think>private only</think>',
    '【回复已截断】模型已达到输出上限，以下是已生成的部分。\n文本',
    '模型未返回可显示的最终答复。',
    'x'.repeat(1024 * 1024 + 1),
  ])
    assert.throws(() => makeWordDelivery(s, '导出 Word'));
});

const python =
  process.env.COLLAB_DOCX_TEST_PYTHON ||
  path.join(
    os.homedir(),
    '.cache',
    'codex-runtimes',
    'codex-primary-runtime',
    'dependencies',
    'python',
    process.platform === 'win32' ? 'python.exe' : 'bin/python3',
  );
const reader =
  fs.existsSync(python) &&
  spawnSync(python, ['-I', '-c', 'import docx'], { windowsHide: true }).status === 0;
test(
  'independent Word reader opens native headings, lists, table and inert code',
  { skip: !reader },
  () => {
    const source = [
      '<think>PRIVATE</think>',
      '# 中文设计记录',
      '## 测量结果',
      '**零件** A & B < 7',
      '- 第一项',
      '3. 第三项',
      '| 项目 | 数量 |',
      '| --- | ---: |',
      '| 螺丝 | 12 |',
      '~~~xml',
      '  <w:fldSimple>\t=1+2',
      '~~~',
      '[参考](https://example.test/说明)',
      '特殊\u0001字符 😀',
    ].join('\n');
    const { name, bytes } = makeWordDelivery(source, '把结果保存为 ../../CON.docx');
    assert.ok(Buffer.isBuffer(bytes));
    assert.equal(name, path.basename(name));
    assert.match(name, /\.docx$/);
    const inspect = `
import sys, io, zipfile, json
from docx import Document
from lxml import etree
b=io.BytesIO(sys.stdin.buffer.read())
d=Document(b)
z=zipfile.ZipFile(b)
assert z.testzip() is None
assert not any('vba' in n.lower() or 'embedding' in n.lower() for n in z.namelist())
for n in z.namelist():
 if n.endswith('.rels'): assert all(r.get('TargetMode')!='External' for r in etree.fromstring(z.read(n)))
print(json.dumps(dict(paras=[[p.style.name,p.text] for p in d.paragraphs], rows=[[c.text for c in r.cells] for r in d.tables[0].rows], lists=len(d.element.xpath('.//w:numPr')), fields=len(d.element.xpath('.//w:fldSimple|.//w:instrText')), strong=any(r.bold and r.text=='零件' for p in d.paragraphs for r in p.runs))))
`;
    const r = spawnSync(python, ['-I', '-B', '-c', inspect], {
      input: bytes,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(r.status, 0, r.stderr);
    const q = JSON.parse(r.stdout);
    assert.deepEqual(q.paras.slice(0, 3), [
      ['Title', '中文设计记录'],
      ['Heading 1', '测量结果'],
      ['Normal', '零件 A & B < 7'],
    ]);
    assert.equal(q.lists, 2);
    assert.equal(q.fields, 0);
    assert.ok(q.strong);
    assert.deepEqual(q.rows, [
      ['项目', '数量'],
      ['螺丝', '12'],
    ]);
    const visible = q.paras.map((p) => p[1]).join('\n');
    assert.ok(visible.includes('  <w:fldSimple>\t=1+2'));
    assert.ok(visible.includes('特殊字符 😀'));
    assert.ok(visible.includes('https://example.test/说明'));
    assert.ok(!visible.includes('PRIVATE'));
  },
);
test('rejects an oversized table instead of silently dropping cells', () => {
  const columns = (v) => Array(60).fill(v).join('|');
  assert.throws(
    () =>
      makeWordDelivery(
        [columns('A'), columns('---'), ...Array(220).fill(columns('x'))].join('\n'),
        '输出 Word',
      ),
    /上限/,
  );
});
