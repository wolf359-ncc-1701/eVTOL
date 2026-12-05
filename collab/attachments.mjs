import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { crc32, inflateRawSync } from 'node:zlib';
import { db, data, one, run, rows, publish, message } from './store.mjs';
import { linkReply, validateReply, withdraw } from './thread-room.mjs';

db.exec(
  'CREATE TABLE IF NOT EXISTS chat_attachments(message INTEGER PRIMARY KEY,file TEXT NOT NULL UNIQUE); CREATE TABLE IF NOT EXISTS upload_receipts(author TEXT,nonce TEXT,thread TEXT,name TEXT,file TEXT,message INTEGER,PRIMARY KEY(author,nonce))',
);
db.exec(
  'CREATE TABLE IF NOT EXISTS room_message_files(message INTEGER NOT NULL,file TEXT PRIMARY KEY);CREATE INDEX IF NOT EXISTS idx_room_message_files ON room_message_files(message)',
);
// Read-only references to earlier deliveries. Recalling the inquiry never owns or deletes the file.
db.exec(
  'CREATE TABLE IF NOT EXISTS room_delivery_refs(message INTEGER NOT NULL,file TEXT NOT NULL,PRIMARY KEY(message,file))',
);
export function bundleFile(thread, id, name, bytes) {
  const fid = publish(thread, name, bytes);
  run('INSERT INTO room_message_files VALUES(?,?)', id, fid);
  return fid;
}
export function selectedFiles(source) {
  if (!Number.isSafeInteger(source)) return [];
  // Resolve explicit files and the directly quoted message, including a fork's canonical copy.
  return rows(
    `WITH cited AS (SELECT ? AS id UNION SELECT replyTo FROM room_message_meta WHERE id=?),
    originals AS (SELECT COALESCE(meta.origin,c.id) id FROM cited c LEFT JOIN room_message_meta meta ON meta.id=c.id WHERE COALESCE(meta.withdrawn,0)=0),
    ids AS (SELECT file FROM room_message_files WHERE message IN (SELECT id FROM originals)
      UNION SELECT file FROM chat_attachments WHERE message IN (SELECT id FROM originals))
    SELECT f.* FROM files f JOIN ids ON ids.file=f.id ORDER BY f.rowid`,
    source,
    source,
  );
}
function extractPassages(text, max, query = '') {
  if (max <= 0) return '';
  if (text.length <= max) return text;
  const keys = new Set(
    (query.toLowerCase().match(/[a-z0-9_]{3,40}|[\u3400-\u9fff]{2,}/g) || [])
      .flatMap((k) =>
        k.charCodeAt(0) < 128
          ? [k]
          : k.length < 4
            ? [k]
            : Array.from({ length: Math.min(k.length - 2, 64) }, (_, i) =>
                k.slice(i, i + 3),
              ),
      )
      .slice(0, 120),
  );
  const width = Math.min(900, max),
    blocks = [];
  for (let i = 0; i < text.length; i += width) {
    const part = text.slice(i, i + width),
      lower = part.toLowerCase();
    blocks.push({
      i,
      part,
      score: [...keys].reduce((n, k) => n + Number(lower.includes(k)), 0),
    });
  }
  if (!blocks.some((b) => b.score > 0)) return text.slice(0, max);
  const picked = blocks
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, Math.max(1, Math.floor(max / (width + 4))))
    .sort((a, b) => a.i - b.i);
  return picked
    .map((b) => b.part)
    .join('\n…\n')
    .slice(0, max);
}
export function bundleContext(files, { images = false, query = '' } = {}) {
  let left = 24576,
    imageBytes = 0;
  const excerpts = [],
    pictures = [];
  for (const [i, f] of files.entries()) {
    let description;
    try {
      const p = preview(f);
      if ((p.kind === 'text' || p.kind === 'office') && typeof p.text === 'string') {
        const max = Math.max(0, Math.min(12000, Math.floor(left / (files.length - i))));
        const snippet = extractPassages(p.text, max, query);
        left -= snippet.length;
        description = {
          text: snippet,
          ...(p.truncated || snippet.length < p.text.length ? { truncated: true } : {}),
        };
      } else if (
        images &&
        ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(p.mime) &&
        pictures.length < 3 &&
        f.size + imageBytes <= 6 * 1024 * 1024
      ) {
        pictures.push({
          mime: p.mime,
          data: fs.readFileSync(path.join(data, 'attachments', f.id)).toString('base64'),
        });
        imageBytes += f.size;
        description = { imagePart: pictures.length };
      } else
        description = {
          note: '未提取正文。具备文件工具的执行器可读取原件，请勿猜测内容。',
          ...(p.kind === 'pdf' ? { format: 'pdf' } : {}),
        };
    } catch {
      description = { note: '读取附件失败。' };
    }
    excerpts.push({ name: f.name, ...description });
  }
  return { text: excerpts.length ? JSON.stringify(excerpts) : '', images: pictures };
}
const runFile = promisify(execFile);
const dependencies = path.join(
  os.homedir(),
  '.cache',
  'codex-runtimes',
  'codex-primary-runtime',
  'dependencies',
);
function localTool(override, candidates) {
  return (override ? [override] : candidates).find(
    (p) => path.isAbsolute(p) && fs.existsSync(p),
  );
}
const pdfNotes = {
  unavailable: '本机缺少可用的 PDF 文字提取工具。',
  password: 'PDF 需要打开密码，未读取正文。',
  restricted: 'PDF 限制复制或提取文字。',
  empty: '前 20 页内没有文字层，页面可能空白或由图形组成。',
  image: '前 20 页内检测到图片，但没有可提取的文字。扫描件需先进行 OCR。',
  timeout: 'PDF 文字提取超时，未读取正文。',
  invalid: 'PDF 无法解析，文件可能损坏或使用不支持的格式。',
  limit: '已达到本次附件提取上限，此 PDF 未读取。',
};
async function localPdfText(file, signal) {
  const binary = localTool(process.env.COLLAB_PDFTOTEXT, [
    path.join(dependencies, 'native', 'poppler', 'Library', 'bin', 'pdftotext.exe'),
    '/usr/bin/pdftotext',
    '/usr/local/bin/pdftotext',
    '/opt/homebrew/bin/pdftotext',
  ]);
  const python = localTool(process.env.COLLAB_PDF_PYTHON, [
    path.join(
      dependencies,
      'python',
      process.platform === 'win32' ? 'python.exe' : 'bin/python3',
    ),
    '/usr/bin/python3',
    '/usr/local/bin/python3',
  ]);
  const options = {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
    maxBuffer: 1024 * 1024,
    signal,
  };
  let status = 'unavailable';
  if (binary) {
    try {
      const { stdout } = await runFile(
        binary,
        ['-f', '1', '-l', '20', '-enc', 'UTF-8', '-nopgbrk', file, '-'],
        { ...options, timeout: 5000 },
      );
      if (stdout.trim()) return { status: 'text', text: stdout.trim() };
      status = 'empty';
    } catch (err) {
      signal?.throwIfAborted();
      if (/password/i.test(err.stderr || '')) return { status: 'password' };
      if (err.code === 3) return { status: 'restricted' };
      if (err.killed) return { status: 'timeout' };
      status = ['ENOENT', 'EACCES'].includes(err.code) ? 'unavailable' : 'invalid';
    }
  }
  if (!python) return { status };
  try {
    const script = fileURLToPath(new URL('./pdf-text.py', import.meta.url));
    const { stdout } = await runFile(
      python,
      ['-I', '-B', '-X', 'utf8', script, file],
      options,
    );
    const result = JSON.parse(stdout);
    return result.status === 'unavailable' ? { status } : result;
  } catch (err) {
    signal?.throwIfAborted();
    return {
      status: err.killed
        ? 'timeout'
        : ['ENOENT', 'EACCES'].includes(err.code)
          ? status
          : 'invalid',
    };
  }
}
export async function addPdfContext(ctx, t, { native = false, signal } = {}) {
  if (!ctx.attachmentContext) return ctx;
  const entries = JSON.parse(ctx.attachmentContext),
    docs = [];
  let bytes = 0;
  let left = Math.max(0, 24576 - entries.reduce((n, e) => n + (e.text?.length || 0), 0)),
    converted = 0;
  for (const [i, e] of entries.entries()) {
    if (e.format !== 'pdf') continue;
    const f = ctx.files[i],
      file = path.join(data, 'attachments', f.id);
    signal?.throwIfAborted();
    if (native && docs.length < 2 && bytes + f.size <= 6 * 1024 * 1024) {
      docs.push({
        name: f.name,
        mime: 'application/pdf',
        data: fs.readFileSync(file).toString('base64'),
      });
      bytes += f.size;
      delete e.note;
      e.documentPart = docs.length;
      continue;
    }
    if (converted >= 3 || left < 100) {
      e.note = pdfNotes.limit;
      continue;
    }
    converted++;
    const result = await localPdfText(file, signal);
    if (result.status === 'text') {
      e.text = extractPassages(result.text, Math.min(10000, left), t.instruction);
      e.note = '已提取前 20 页范围内的文字摘录，扫描件、公式和插图可能缺失。';
      left -= e.text.length;
    } else e.note = pdfNotes[result.status] || pdfNotes.invalid;
  }
  ctx.attachmentContext = JSON.stringify(entries);
  if (docs.length) ctx.documents = docs;
  return ctx;
}
export function uploadedBefore(author, nonce, thread, name) {
  if (!nonce) return null;
  const prior = one(
    'SELECT * FROM upload_receipts WHERE author=? AND nonce=?',
    author,
    nonce,
  );
  if (!prior) return null;
  if (prior.name == null || !one('SELECT id FROM files WHERE id=?', prior.file))
    throw Object.assign(Error('这个附件已撤回'), { status: 410 });
  if (prior.thread !== thread || prior.name !== name)
    throw Object.assign(Error('同一上传编号已用于其他附件'), { status: 409 });
  return { id: prior.file, messageId: prior.message };
}
export function upload(me, thread, name, bytes, replyTo, nonce) {
  const prior = uploadedBefore(me.name, nonce, thread, name);
  if (prior) return prior;
  let stored;
  db.exec('SAVEPOINT post_file');
  try {
    const parent = validateReply(thread, replyTo),
      file = publish(thread, name, bytes);
    stored = one('SELECT * FROM files WHERE id=?', file);
    const id = message(thread, me.name, stored.name, 'file');
    linkReply(id, parent);
    run('INSERT INTO chat_attachments VALUES(?,?)', id, file);
    if (nonce)
      run(
        'INSERT INTO upload_receipts VALUES(?,?,?,?,?,?)',
        me.name,
        nonce,
        thread,
        name,
        file,
        id,
      );
    db.exec('RELEASE post_file');
    return { id: file, messageId: id };
  } catch (e) {
    try {
      db.exec('ROLLBACK TO post_file; RELEASE post_file');
    } finally {
      if (stored) discardPublishedFile(stored);
    }
    throw e;
  }
}
export function attachmentMessages(messages) {
  const byMessage = new Map(
    rows('SELECT message,file FROM chat_attachments').map((x) => [x.message, x.file]),
  );
  const sets = new Map();
  for (const r of rows('SELECT message,file FROM room_message_files ORDER BY rowid')) {
    if (!sets.has(r.message)) sets.set(r.message, []);
    sets.get(r.message).push(r.file);
  }
  for (const r of rows(
    'SELECT r.message,r.file FROM room_delivery_refs r JOIN files f ON f.id=r.file ORDER BY r.rowid',
  )) {
    if (!sets.has(r.message)) sets.set(r.message, []);
    sets.get(r.message).push(r.file);
  }
  const plugins = new Map();
  for (const r of rows(
    'SELECT t.source,s.options FROM tasks t JOIN task_settings s ON s.task=t.id WHERE t.parent IS NULL',
  )) {
    const p = JSON.parse(r.options).plugins;
    if (p?.length) plugins.set(r.source, p);
  }
  return messages.map((m) => ({
    ...m,
    fileId: m.withdrawn ? null : byMessage.get(m.canonicalId) || null,
    ...(!m.withdrawn && sets.has(m.canonicalId)
      ? { fileIds: sets.get(m.canonicalId) }
      : {}),
    ...(!m.withdrawn && plugins.has(m.canonicalId)
      ? { plugins: plugins.get(m.canonicalId) }
      : {}),
  }));
}
export function removeAttachment(id) {
  for (const f of rows(
    'SELECT f.* FROM room_message_files b JOIN files f ON f.id=b.file WHERE b.message=?',
    id,
  ))
    removeStoredFile(f);
  const f = one(
    'SELECT f.* FROM chat_attachments a JOIN files f ON f.id=a.file WHERE a.message=?',
    id,
  );
  if (!f) return;
  removeStoredFile(f);
}
const fileRecords =
  "SELECT f.id,f.thread,f.name,f.size,f.local,m.id AS messageId,COALESCE(m.author,bm.author) AS uploader FROM files f LEFT JOIN chat_attachments a ON a.file=f.id LEFT JOIN messages m ON m.id=a.message AND m.thread=f.thread AND m.kind='file' LEFT JOIN room_message_files b ON b.file=f.id LEFT JOIN messages bm ON bm.id=b.message AND bm.thread=f.thread";
const mayDelete = (me, f) =>
  me.role === 'owner' || (me.role === 'member' && f.uploader === me.name);
export function roomFiles(me) {
  return rows(fileRecords + ' ORDER BY f.rowid').map((f) => ({
    id: f.id,
    thread: f.thread,
    name: f.name,
    size: f.size,
    canDelete: mayDelete(me, f),
  }));
}
export function deleteRoomFile(me, id) {
  if (!['owner', 'member'].includes(me.role))
    throw Object.assign(Error('需要成员身份'), { status: 403 });
  if (typeof id !== 'string' || !/^[-\w]{1,120}$/.test(id))
    throw Object.assign(Error('附件编号无效'), { status: 400 });
  db.exec('SAVEPOINT delete_room_file');
  try {
    const f = one(fileRecords + ' WHERE f.id=?', id);
    if (!f) throw Object.assign(Error('附件已删除或不存在'), { status: 404 });
    if (!mayDelete(me, f))
      throw Object.assign(Error('仅上传者或主持人可删除附件'), { status: 403 });
    const active = f.messageId ? withdraw(me, f.messageId, { manageFile: true }) : [];
    removeStoredFile(f);
    db.exec('RELEASE delete_room_file');
    return active;
  } catch (e) {
    db.exec('ROLLBACK TO delete_room_file; RELEASE delete_room_file');
    throw e;
  }
}
function removeStoredFile(f) {
  // Remove it from future context and download authorization first.
  run('DELETE FROM files WHERE id=?', f.id);
  run('DELETE FROM room_message_files WHERE file=?', f.id);
  run('UPDATE upload_receipts SET name=NULL WHERE file=?', f.id);
  discardPublishedFile(f);
}
export function discardPublishedFile(f) {
  const inputs = path.join(data, 'projects', f.thread, 'inputs');
  const copy = path.resolve(data, 'projects', f.thread, f.local);
  for (const [file, dir] of [
    [copy, inputs],
    [path.join(data, 'attachments', f.id), path.join(data, 'attachments')],
  ]) {
    try {
      if (
        path.dirname(file) === dir &&
        fs.realpathSync(dir) === dir &&
        fs.lstatSync(file).isFile()
      )
        fs.unlinkSync(file);
    } catch {}
  }
}

const textLimit = 65536;
const textExtensions = new Set(
  'txt md csv tsv json xml yaml yml js ts py css html htm svg sql log ini cfg conf ps1 sh bat cpp c h java rs toml step stp gcode diff patch'.split(
    ' ',
  ),
);
const decodeXml = (s) =>
  s.replace(
    /&(?:amp|lt|gt|quot|apos);/g,
    (m) => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" })[m],
  );
const officeFormats = {
  docx: {
    main: 'word/document.xml',
    type: 'wordprocessingml.document',
    root: 'document',
    parts: /^word\/document\.xml$/,
  },
  xlsx: {
    main: 'xl/workbook.xml',
    type: 'spreadsheetml.sheet',
    root: 'workbook',
    parts: /^xl\/(sharedStrings|worksheets\/sheet1)\.xml$/,
  },
  pptx: {
    main: 'ppt/presentation.xml',
    type: 'presentationml.presentation',
    root: 'presentation',
    parts: /^ppt\/slides\/slide[1-4]\.xml$/,
  },
};
const officePartLimit = 2 * 1024 * 1024;
function packageElements(xml, name) {
  const tags = xml
    ?.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, '')
    .matchAll(new RegExp('<(?:[\\w.-]+:)?' + name + '\\s+([^<>]*)/?>', 'g'));
  return Array.from(tags || [], (m) =>
    Object.fromEntries(
      Array.from(
        m[1].matchAll(/(?:^|\s)([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g),
        (a) => [a[1], a[2] ?? a[3]],
      ),
    ),
  );
}
function officePreview(file, ext) {
  const buf = fs.readFileSync(file),
    tail = buf.lastIndexOf(Buffer.from([80, 75, 5, 6]));
  if (
    tail < 0 ||
    tail + 22 > buf.length ||
    tail + 22 + buf.readUInt16LE(tail + 20) !== buf.length
  )
    return null;
  const count = buf.readUInt16LE(tail + 10),
    dir = buf.readUInt32LE(tail + 16),
    entries = new Map();
  if (
    count > 6000 ||
    dir + buf.readUInt32LE(tail + 12) !== tail ||
    buf.readUInt32LE(tail + 4) !== 0 ||
    buf.readUInt16LE(tail + 8) !== count
  )
    return null;
  let pos = dir;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > tail || buf.readUInt32LE(pos) !== 0x02014b50) return null;
    const len = buf.readUInt16LE(pos + 28),
      rawName = buf.subarray(pos + 46, pos + 46 + len),
      name = rawName.toString('utf8');
    const entry = {
      rawName,
      start: buf.readUInt32LE(pos + 42),
      compressed: buf.readUInt32LE(pos + 20),
      size: buf.readUInt32LE(pos + 24),
      method: buf.readUInt16LE(pos + 10),
      flags: buf.readUInt16LE(pos + 8),
      checksum: buf.readUInt32LE(pos + 16),
    };
    pos += 46 + len + buf.readUInt16LE(pos + 30) + buf.readUInt16LE(pos + 32);
    if (pos > tail || entries.has(name)) return null;
    entries.set(name, entry);
  }
  if (pos !== tail) return null;
  function readPart(entry) {
    if (!entry) return null;
    const { rawName, start, compressed, size, method, flags, checksum } = entry;
    if (
      size > officePartLimit ||
      compressed > officePartLimit ||
      flags & 1 ||
      start + 30 > dir ||
      buf.readUInt32LE(start) !== 0x04034b50 ||
      buf.readUInt16LE(start + 8) !== method ||
      buf.readUInt16LE(start + 6) !== flags
    )
      return null;
    const nameEnd = start + 30 + buf.readUInt16LE(start + 26),
      body = nameEnd + buf.readUInt16LE(start + 28);
    if (body + compressed > dir || !buf.subarray(start + 30, nameEnd).equals(rawName))
      return null;
    const packed = buf.subarray(body, body + compressed);
    const plain =
      method === 0
        ? packed
        : method === 8
          ? inflateRawSync(packed, { maxOutputLength: officePartLimit })
          : null;
    return plain?.length === size && crc32(plain) === checksum
      ? plain.toString('utf8')
      : null;
  }
  const format = officeFormats[ext],
    mime = 'application/vnd.openxmlformats-officedocument.' + format.type;
  const manifest = readPart(entries.get('[Content_Types].xml')),
    relationships = readPart(entries.get('_rels/.rels'));
  if (
    !packageElements(manifest, 'Override').some(
      (a) => a.PartName === '/' + format.main && a.ContentType === mime + '.main+xml',
    )
  )
    return null;
  const officeRelations = [
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument',
    'http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument',
  ];
  if (
    !packageElements(relationships, 'Relationship').some(
      (a) =>
        officeRelations.includes(a.Type) &&
        [format.main, '/' + format.main].includes(a.Target) &&
        (!a.TargetMode || a.TargetMode === 'Internal'),
    )
  )
    return null;
  const main = readPart(entries.get(format.main));
  if (
    !main ||
    !new RegExp(
      '^\\s*(?:<\\?xml[^?]*\\?>\\s*)?(?:<!--[\\s\\S]*?-->\\s*)*<(?:[\\w.-]+:)?' +
        format.root +
        '(?:[\\s/>])',
    ).test(main)
  )
    return null;
  const chunks = [];
  let truncated = false;
  for (const [name, entry] of entries) {
    if (!format.parts.test(name) || chunks.length >= 5) continue;
    const xml = name === format.main ? main : readPart(entry);
    if (xml === null) {
      truncated = true;
      continue;
    }
    const tags =
      ext === 'xlsx'
        ? /<(?:t|v)(?:\s[^>]*)?>([^<]*)<\/(?:t|v)>/g
        : /<(?:w|a):t(?:\s[^>]*)?>([^<]*)<\/(?:w|a):t>/g;
    const parts = [];
    let length = 0;
    for (const m of xml.matchAll(tags)) {
      parts.push(decodeXml(m[1]));
      length += m[1].length + 1;
      if (length >= textLimit) {
        truncated = true;
        break;
      }
    }
    if (parts.length) chunks.push(parts.join(ext === 'xlsx' ? ' · ' : ' '));
  }
  const result = chunks.join('\n');
  return {
    mime,
    ...(result
      ? {
          text: result.slice(0, textLimit),
          truncated: truncated || result.length > textLimit,
        }
      : {}),
  };
}
export function preview(f) {
  const file = path.join(data, 'attachments', f.id),
    fd = fs.openSync(file, 'r'),
    b = Buffer.alloc(Math.min(f.size, textLimit));
  try {
    fs.readSync(fd, b, 0, b.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  const ext = path.extname(f.name).slice(1).toLowerCase(),
    info = {
      name: f.name,
      size: f.size,
      kind: 'other',
      mime: 'application/octet-stream',
    };
  const starts = (...prefix) => prefix.every((v, i) => b[i] === v);
  const tag = (at, s) => b.toString('latin1', at, at + s.length) === s;
  let type;
  if (starts(137, 80, 78, 71, 13, 10, 26, 10)) type = 'image/png';
  else if (starts(255, 216, 255)) type = 'image/jpeg';
  else if (tag(0, 'GIF87a') || tag(0, 'GIF89a')) type = 'image/gif';
  else if (tag(0, 'RIFF') && tag(8, 'WEBP')) type = 'image/webp';
  else if (tag(4, 'ftyp') && (tag(8, 'avif') || tag(8, 'avis'))) type = 'image/avif';
  else if (tag(0, '%PDF-')) type = 'application/pdf';
  else if (tag(0, 'RIFF') && tag(8, 'WAVE')) type = 'audio/wav';
  else if (tag(0, 'ID3') || (ext === 'mp3' && b[0] === 255 && (b[1] & 224) === 224))
    type = 'audio/mpeg';
  else if (tag(0, 'fLaC')) type = 'audio/flac';
  else if (tag(0, 'OggS')) type = ext === 'ogv' ? 'video/ogg' : 'audio/ogg';
  else if (tag(4, 'ftyp'))
    type = ['m4a', 'm4b'].includes(ext) ? 'audio/mp4' : 'video/mp4';
  else if (starts(26, 69, 223, 163) && ext === 'webm') type = 'video/webm';
  if (type)
    return {
      ...info,
      kind: type === 'application/pdf' ? 'pdf' : type.split('/')[0],
      mime: type,
      url: '/api/media/' + f.id,
    };
  if (Object.hasOwn(officeFormats, ext) && starts(80, 75, 3, 4)) {
    try {
      const snippet = officePreview(file, ext);
      if (snippet) return { ...info, kind: 'office', ...snippet };
    } catch {}
  }
  const utf16 = starts(255, 254) ? 'utf-16le' : starts(254, 255) ? 'utf-16be' : null;
  if (utf16 || !b.includes(0)) {
    try {
      const text = new TextDecoder(utf16 || 'utf-8', { fatal: true }).decode(b, {
        stream: f.size > b.length,
      });
      if (!/[\x00-\x08\x0e-\x1f]/.test(text) && (textExtensions.has(ext) || text.trim()))
        return {
          ...info,
          kind: 'text',
          mime: 'text/plain',
          text,
          truncated: f.size > b.length,
        };
    } catch {}
  }
  return info;
}
export function streamMedia(req, res, f) {
  const info = preview(f);
  if (!info.url) throw Object.assign(Error('此文件没有内嵌媒体预览'), { status: 415 });
  const headers = {
    'Content-Type': info.mime,
    'Accept-Ranges': 'bytes',
    'Content-Security-Policy': "sandbox; default-src 'none'; frame-ancestors 'self'",
    'X-Frame-Options': 'SAMEORIGIN',
    'Content-Disposition': 'inline',
  };
  let start = 0,
    end = f.size - 1;
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m && (m[1] || m[2])) {
      start = m[1] ? Number(m[1]) : Math.max(0, f.size - Number(m[2]));
      end = m[1] && m[2] ? Math.min(Number(m[2]), end) : end;
    }
    if (!m || (!m[1] && !m[2]) || !Number.isSafeInteger(start) || start > end) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + f.size });
      return res.end();
    }
    headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + f.size;
  }
  res.writeHead(range ? 206 : 200, { ...headers, 'Content-Length': end - start + 1 });
  const stream = fs.createReadStream(path.join(data, 'attachments', f.id), {
    start,
    end,
  });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

const fileOrigins = `FROM files f
  LEFT JOIN chat_attachments a ON a.file=f.id
  LEFT JOIN room_message_files b ON b.file=f.id
  WHERE f.thread=?`;

// Legacy files without a message link are visible in their own discussion.
export function taskFiles(task, limit = 256) {
  return rows(
    `SELECT f.id,f.thread,f.name,f.size,f.local ${fileOrigins}
    AND COALESCE(a.message,b.message,0)<=?
    ORDER BY f.rowid DESC LIMIT ?`,
    task.thread,
    task.source ?? Number.MAX_SAFE_INTEGER,
    limit,
  );
}
export function laterFilePaths(task) {
  if (!Number.isSafeInteger(task.source)) return new Set();
  return new Set(
    rows(
      `SELECT f.local ${fileOrigins}
    AND COALESCE(a.message,b.message,0)>?`,
      task.thread,
      task.source,
    ).map((row) => row.local),
  );
}
