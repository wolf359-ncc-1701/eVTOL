import { rows, one } from '../server/store.mjs';
import { roomWorkspace } from './workspace-access.mjs';
import { secretPath, safeText } from '../server/repo-doc-context.mjs';
import {
  bundleContext,
  addPdfContext,
  selectedFiles,
  taskFiles,
} from '../server/attachments.mjs';
// Register document readers against immutable room file IDs, never a host path provided by the model.
export async function agentSpace(t, { signal } = {}) {
  const base = await roomWorkspace(t, { signal });
  const docs = taskFiles(t).filter(
    (f) =>
      !f.name.startsWith('.') &&
      !secretPath.test(f.name) &&
      /\.(pdf|docx|xlsx|pptx)$/i.test(f.name),
  );
  if (!docs.length) return base;
  const inventory = docs.map((f) => f.local),
    q = String(t.instruction || '').toLowerCase();
  const selected = new Set(
    [...selectedFiles(t.source), ...selectedFiles(t.materialSource)].map((f) => f.id),
  );
  const grams = new Set(
    (q.match(/[a-z0-9_-]{3,}|[\u3400-\u9fff]{2,}/g) || []).flatMap((w) =>
      /^[\u3400-\u9fff]/.test(w)
        ? Array.from({ length: Math.min(60, w.length - 1) }, (_, i) => w.slice(i, i + 2))
        : [w],
    ),
  );
  const ranked = docs.map((f) => ({
    f,
    score: q.includes(f.name.toLowerCase())
      ? 100
      : [...grams].reduce(
          (n, g) =>
            n +
            Number(
              f.name
                .replace(/\.[^.]*$/, '')
                .toLowerCase()
                .includes(g),
            ),
          0,
        ),
  }));
  async function docText(f) {
    if (!one('SELECT id FROM files WHERE thread=? AND id=?', t.thread, f.id))
      throw Error('附件已删除。');
    const rich = bundleContext([f], { query: q }),
      ctx = await addPdfContext({ files: [f], attachmentContext: rich.text }, t, {
        signal,
      });
    const e = JSON.parse(ctx.attachmentContext)[0];
    return e.text
      ? safeText(Buffer.from(e.text)) || '该文件不适合自动提供正文。'
      : e.note || '此文件未取得正文。';
  }
  const samples = [];
  for (const { f } of ranked
    .filter((x) => x.score >= 2 && !selected.has(x.f.id))
    .sort((a, b) => b.score - a.score)
    .slice(0, 2)) {
    signal?.throwIfAborted();
    samples.push({ file: f.local, excerpt: (await docText(f)).slice(0, 2600) });
  }
  const extra =
    '\n本讨论可按路径读取的文档附件（返回有界文字摘录）\n' +
    inventory.slice(0, 48).join('\n') +
    (samples.length ? '\n与任务有关的附件摘录：\n' + JSON.stringify(samples) : '');
  return {
    ...base,
    overview: base.overview + extra,
    list: async (prefix = '') =>
      (await base.list(prefix)) +
      '\n' +
      inventory
        .filter((n) => n.startsWith(prefix))
        .slice(0, 64)
        .join('\n'),
    search: async (key) =>
      (await base.search(key)) +
      '\n' +
      inventory
        .filter((n) => n.toLowerCase().includes(key.toLowerCase()))
        .slice(0, 48)
        .join('\n'),
    read: async (key, opts = {}) => {
      const f = docs.find((d) => d.local === key);
      if (!f) return base.read(key, opts);
      const offset = Math.max(0, opts.offset || 0);
      return (
        (await docText(f)).slice(offset, offset + 8000) || '已到达可提取摘录的末尾。'
      );
    },
  };
}
