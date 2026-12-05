import { DatabaseSync } from 'node:sqlite';
import { randomBytes, createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
export const data = path.resolve(process.env.COLLAB_DATA || path.join(root, 'data'));
fs.mkdirSync(data, { recursive: true });
export const db = new DatabaseSync(path.join(data, 'room.sqlite'));
db.exec(`
 PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS persons(name TEXT PRIMARY KEY COLLATE NOCASE, role TEXT NOT NULL, hash TEXT UNIQUE, seen INTEGER DEFAULT 0);
 CREATE TABLE IF NOT EXISTS threads(id TEXT PRIMARY KEY,title TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY,thread TEXT,author TEXT,text TEXT,time TEXT,kind TEXT,nonce TEXT, UNIQUE(author,nonce));
 CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,thread TEXT,agent TEXT,owner TEXT,status TEXT,instruction TEXT,handoff TEXT,parent TEXT,heartbeat INTEGER,source INTEGER);
 CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY,thread TEXT,name TEXT,size INTEGER,local TEXT);
 CREATE TABLE IF NOT EXISTS task_settings(task TEXT PRIMARY KEY, options TEXT NOT NULL, usage TEXT);
 CREATE TABLE IF NOT EXISTS room_task_materials(task TEXT PRIMARY KEY,pdfChars INTEGER,pdfEmpty INTEGER,pdfNative INTEGER,repoDocs INTEGER);
 CREATE TABLE IF NOT EXISTS room_activity(seq INTEGER PRIMARY KEY AUTOINCREMENT,task TEXT NOT NULL,label TEXT NOT NULL,kind TEXT NOT NULL,time TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS worker_capabilities(name TEXT PRIMARY KEY, capabilities TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS repositories(thread TEXT PRIMARY KEY,url TEXT NOT NULL,branch TEXT NOT NULL,revision TEXT NOT NULL);
 INSERT OR IGNORE INTO threads VALUES('general','项目大厅');
`);
export const one = (sql, ...args) => db.prepare(sql).get(...args);
export const rows = (sql, ...args) => db.prepare(sql).all(...args);
export const run = (sql, ...args) => db.prepare(sql).run(...args);
export const uid = () => randomUUID();
export const hash = (s) => createHash('sha256').update(s).digest('hex');
export function account(name, role) {
  const token = randomBytes(32).toString('base64url');
  run('INSERT INTO persons(name,role,hash) VALUES(?,?,?)', name, role, hash(token));
  return token;
}
if (!one("SELECT name FROM persons WHERE role='owner'")) {
  const token = account('主持人', 'owner');
  fs.writeFileSync(path.join(data, 'owner.key'), token, { mode: 0o600, flag: 'wx' });
}
export function message(thread, author, text, kind = 'chat', nonce = null) {
  return Number(
    run(
      'INSERT INTO messages(thread,author,text,time,kind,nonce) VALUES(?,?,?,?,?,?)',
      thread,
      author,
      text,
      new Date().toISOString(),
      kind,
      nonce,
    ).lastInsertRowid,
  );
}
if (!one("SELECT name FROM persons WHERE role='bridge'")) {
  fs.writeFileSync(path.join(data, 'webui.key'), account('OpenWebUI', 'bridge'), {
    mode: 0o600,
    flag: 'wx',
  });
}
export function workspace(thread) {
  const dir = path.join(data, 'projects', thread);
  fs.mkdirSync(path.join(dir, 'outputs'), { recursive: true });
  return dir;
}
export function publish(thread, name, buf) {
  const id = uid(),
    safe = name.replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(0, 110) || 'attachment';
  const dir = path.join(data, 'attachments');
  fs.mkdirSync(dir, { recursive: true });
  const local = id.slice(0, 8) + '-' + safe;
  const inputs = path.join(workspace(thread), 'inputs');
  fs.mkdirSync(inputs, { recursive: true });
  if (fs.realpathSync(inputs) !== inputs) throw Error('附件目录指向其他路径');
  const blob = path.join(dir, id),
    copy = path.join(inputs, local);
  let madeBlob = false,
    madeCopy = false;
  try {
    fs.writeFileSync(blob, buf, { flag: 'wx' });
    madeBlob = true;
    fs.writeFileSync(copy, buf, { flag: 'wx' });
    madeCopy = true;
    run(
      'INSERT INTO files VALUES(?,?,?,?,?)',
      id,
      thread,
      safe,
      buf.length,
      'inputs/' + local,
    );
  } catch (e) {
    for (const [created, p] of [
      [madeBlob, blob],
      [madeCopy, copy],
    ])
      if (created)
        try {
          fs.unlinkSync(p);
        } catch {}
    throw e;
  }
  return id;
}
