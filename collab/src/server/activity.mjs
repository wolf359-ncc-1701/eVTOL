import { db, rows, one, run } from './store.mjs';
import { safePath } from '../runtime/agent-runtime.mjs';
const listeners = new Set();
db.exec(
  'CREATE TABLE IF NOT EXISTS room_activity(seq INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT NOT NULL,label TEXT NOT NULL,kind TEXT NOT NULL,time TEXT NOT NULL); CREATE INDEX IF NOT EXISTS room_activity_task ON room_activity(task,seq)',
);
if (!rows('PRAGMA table_info(room_activity)').some((x) => x.name === 'event'))
  db.exec("ALTER TABLE room_activity ADD COLUMN event TEXT NOT NULL DEFAULT '{}'");
const types = new Set([
  'session.start',
  'session.end',
  'model.start',
  'tool.start',
  'tool.end',
  'file.read',
  'file.write',
  'command',
  'artifact',
  'commentary',
  'error',
  'status',
]);
const outcomes = new Set(['running', 'ok', 'error', 'cancelled', 'partial', 'unknown']);
const ident = (s) => typeof s === 'string' && /^[-\w.:]{1,128}$/.test(s);
export function activity(t, entry, kind = 'action', { terminal = false } = {}) {
  if (typeof entry === 'string')
    entry = { label: entry, type: kind === 'commentary' ? 'commentary' : 'status' };
  if (!t || !types.has(entry?.type) || typeof entry.label !== 'string') return;
  const label = entry.label
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .trim()
    .slice(0, 420);
  if (
    !label ||
    (!terminal && one('SELECT status FROM tasks WHERE id=?', t.id)?.status !== 'running')
  )
    return;
  const { type, callId, tool, outcome, fileId } = entry,
    path = safePath(entry.path);
  const meta = {
    type,
    ...(typeof callId === 'string' && /^[-\w.:]{1,256}$/.test(callId) ? { callId } : {}),
    ...(ident(tool) ? { tool } : {}),
    ...(outcomes.has(outcome) ? { outcome } : {}),
    ...(path ? { path } : {}),
    ...(ident(fileId) ? { fileId } : {}),
  };
  const event = JSON.stringify(meta);
  if (
    type === 'status' &&
    one('SELECT label FROM room_activity WHERE task=? ORDER BY seq DESC LIMIT 1', t.id)
      ?.label === label
  )
    return;
  kind = type === 'commentary' ? 'commentary' : 'action';
  const time = new Date().toISOString(),
    seq = Number(
      run(
        'INSERT INTO room_activity(task,label,kind,time,event) VALUES(?,?,?,?,?)',
        t.id,
        label,
        kind,
        time,
        event,
      ).lastInsertRowid,
    );
  run(
    'DELETE FROM room_activity WHERE task=? AND seq<(SELECT seq FROM room_activity WHERE task=? ORDER BY seq DESC LIMIT 1 OFFSET 127)',
    t.id,
    t.id,
  );
  const packet = {
    thread: t.thread,
    task: t.id,
    agent: t.agent,
    source: t.source,
    entry: { seq, label, kind, time, ...meta },
  };
  for (const conn of listeners) if (conn.thread === t.thread) conn.send(packet);
}
export function withActivity(tasks) {
  const by = new Map(tasks.map((t) => [t.id, t]));
  if (!tasks.length) return tasks;
  for (const { task, event, ...entry } of rows(
    'SELECT task,seq,label,kind,time,event FROM room_activity WHERE task IN (' +
      tasks.map(() => '?').join(',') +
      ') ORDER BY seq',
    ...by.keys(),
  ))
    (by.get(task).activity ??= []).push({ ...entry, ...JSON.parse(event) });
  return tasks;
}
export function sendRoomText(task, live) {
  const packet = {
    thread: task.thread,
    task: task.id,
    agent: task.agent,
    source: task.source,
    live,
  };
  for (const connection of listeners) {
    if (connection.thread === task.thread) connection.text(packet);
  }
}
export function activityStream(res, thread, member) {
  if (
    listeners.size >= 160 ||
    [...listeners].filter((c) => c.member === member).length >= 8
  )
    throw Object.assign(Error('实时连接较多，页面会通过轮询同步。'), { status: 429 });
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3500\n: connected\n\n');
  const write = (s) => {
    if (
      !res.destroyed &&
      !res.writableEnded &&
      !res.write(s) &&
      res.writableLength > 65536
    )
      res.destroy();
  };
  const conn = {
    thread,
    member,
    text: (packet) => write('event: room-text\ndata: ' + JSON.stringify(packet) + '\n\n'),
    send: (p) =>
      write(
        'id: ' + p.entry.seq + '\nevent: activity\ndata: ' + JSON.stringify(p) + '\n\n',
      ),
  };
  const beat = setInterval(() => write(': keep-alive\n\n'), 15000);
  beat.unref();
  listeners.add(conn);
  res.once('close', () => {
    clearInterval(beat);
    listeners.delete(conn);
  });
}
