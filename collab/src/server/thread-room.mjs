import { db, one, rows, run, uid, hash } from './store.mjs';
import { publicAnswer } from '../providers/public-answer.mjs';
import { builtinAgents, isControlOutput } from '../runtime/agent-runtime.mjs';
import { enabledAgentNames } from './agent-availability.mjs';

db.exec(`
CREATE TABLE IF NOT EXISTS room_thread_meta(thread TEXT PRIMARY KEY, createdBy TEXT, parentThread TEXT, forkMessage INTEGER);
CREATE TABLE IF NOT EXISTS room_thread_user(member TEXT COLLATE NOCASE, thread TEXT, pinned INTEGER DEFAULT 0, archived INTEGER DEFAULT 0, lastRead INTEGER DEFAULT 0, PRIMARY KEY(member,thread));
CREATE TABLE IF NOT EXISTS room_message_meta(id INTEGER PRIMARY KEY, origin INTEGER, replyTo INTEGER, withdrawn INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS room_result_summary(message INTEGER PRIMARY KEY,summary TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS room_message_origin ON room_message_meta(origin);
CREATE INDEX IF NOT EXISTS room_messages_thread_id ON messages(thread,id);
CREATE INDEX IF NOT EXISTS room_tasks_source ON tasks(source);
CREATE INDEX IF NOT EXISTS room_tasks_parent ON tasks(parent);
CREATE TABLE IF NOT EXISTS room_worker_owner(agent TEXT PRIMARY KEY COLLATE NOCASE, member TEXT COLLATE NOCASE);
CREATE TABLE IF NOT EXISTS room_fork_receipts(member TEXT COLLATE NOCASE, request TEXT, signature TEXT, id TEXT, PRIMARY KEY(member,request));
CREATE TABLE IF NOT EXISTS room_initial_state(key TEXT PRIMARY KEY,value INTEGER NOT NULL);
INSERT OR IGNORE INTO room_initial_state SELECT 'read-baseline',COALESCE(MAX(id),0) FROM messages;
INSERT OR IGNORE INTO room_thread_meta(thread,createdBy) SELECT 'general',name FROM persons WHERE role='owner' ORDER BY rowid LIMIT 1;
`);
const baseline = one(
  "SELECT value FROM room_initial_state WHERE key='read-baseline'",
).value;
const tombstone = '[消息已撤回]';
// SQLite's NOCASE identity index folds ASCII only. Full Unicode case folding here would
// accidentally authorize a different registered person (for example É and é).
const identity = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
const same = (a, b) =>
  typeof a === 'string' && typeof b === 'string' && identity(a) === identity(b);
function bad(status, message) {
  throw Object.assign(Error(message), { status });
}
function requireHuman(me) {
  if (!me?.name || !['member', 'owner'].includes(me.role)) bad(403, '需要成员身份');
}
function thread(id) {
  if (typeof id !== 'string') bad(400, '讨论编号无效');
  const t = one('SELECT * FROM threads WHERE id=?', id);
  if (!t) bad(404, '讨论不存在');
  return t;
}
function human(name) {
  const p =
    typeof name === 'string' &&
    one("SELECT name FROM persons WHERE name=? AND role IN ('member','owner')", name);
  if (!p) bad(400, '成员不存在');
  return p.name;
}
function num(v) {
  if (
    (typeof v === 'string' && !/^[1-9]\d*$/.test(v)) ||
    !['number', 'string'].includes(typeof v) ||
    !Number.isSafeInteger(Number(v)) ||
    Number(v) <= 0
  )
    bad(400, '消息编号无效');
  return Number(v);
}
function title(v) {
  if (typeof v !== 'string' || !v.trim() || v.trim().length > 80)
    bad(400, '讨论标题应为 1 至 80 个字符');
  return v.trim();
}
function tx(fn) {
  db.exec('SAVEPOINT room_action');
  try {
    const v = fn();
    db.exec('RELEASE room_action');
    return v;
  } catch (e) {
    db.exec('ROLLBACK TO room_action; RELEASE room_action');
    throw e;
  }
}

// For pre-migration AI messages the server nonce and the matching task give the source
// without rewriting any history. A member-chosen nonce is never enough to create a link.
const messageSelect = `SELECT m.id,m.thread,m.author,m.text,m.time,m.kind,s.summary AS savedSummary,orig.text AS originalText,
 (SELECT t.id FROM tasks t WHERE m.kind IN ('result','error') AND substr(m.nonce,1,4)='job:' AND t.id=substr(m.nonce,5) AND t.thread=m.thread AND t.agent=m.author AND t.source<m.id) AS taskId,
 COALESCE(mm.replyTo,(SELECT t.source FROM tasks t JOIN messages src ON src.id=t.source AND src.thread=m.thread
   WHERE m.kind IN ('result','error') AND t.id=substr(m.nonce,5) AND substr(m.nonce,1,4)='job:' AND t.agent=m.author AND t.thread=m.thread AND t.source<m.id)) AS replyTo,
 mm.origin AS copiedFrom, COALESCE(mm.origin,m.id) AS originMessage, COALESCE(orig.thread,m.thread) AS originThread,
 MAX(COALESCE(mm.withdrawn,0),COALESCE(om.withdrawn,0)) AS withdrawn
 FROM messages m LEFT JOIN room_message_meta mm ON mm.id=m.id
 LEFT JOIN messages orig ON orig.id=mm.origin LEFT JOIN room_message_meta om ON om.id=orig.id
 LEFT JOIN room_result_summary s ON s.message=COALESCE(mm.origin,m.id)`;
function expose(m) {
  const { copiedFrom, savedSummary, originalText, ...v } = m;
  const result = m.kind === 'result',
    answer = result ? publicAnswer(m.text) : m.text;
  const invalidDelivery = !!(
    !m.withdrawn &&
    result &&
    isControlOutput(originalText == null ? answer : publicAnswer(originalText))
  );
  return {
    ...v,
    canonicalId: m.originMessage,
    text: m.withdrawn
      ? tombstone
      : invalidDelivery
        ? '这次任务将工具请求当作最终回复，交付无效。'
        : answer,
    ...(invalidDelivery ? { invalidDelivery } : {}),
    ...(!m.withdrawn && result && !invalidDelivery && savedSummary
      ? { reasoningSummary: savedSummary }
      : {}),
    withdrawn: !!m.withdrawn,
    inherited: copiedFrom != null,
  };
}
export const roomMessages = () => rows(messageSelect + ' ORDER BY m.id').map(expose);
function msg(id) {
  const v = one(messageSelect + ' WHERE m.id=?', id);
  return v ? expose(v) : null;
}
export function recordCreator(id, name) {
  thread(id);
  const owner = human(name);
  run(
    'INSERT INTO room_thread_meta(thread,createdBy) VALUES(?,?) ON CONFLICT(thread) DO UPDATE SET createdBy=excluded.createdBy WHERE createdBy IS NULL',
    id,
    owner,
  );
}
export function touchMember(name) {
  if (typeof name === 'string')
    run(
      "UPDATE persons SET seen=? WHERE name=? AND role IN ('member','owner') AND seen<?",
      Date.now(),
      name,
      Date.now() - 5000,
    );
}
export function roomMembers() {
  const members = rows(
    "SELECT name,role,seen FROM persons WHERE role IN ('member','owner') ORDER BY (role='owner') DESC,rowid",
  );
  const workers = rows(
    "SELECT w.name AS agent,o.member FROM room_worker_owner o JOIN persons w ON w.name=o.agent AND w.role='worker' ORDER BY w.rowid",
  );
  const primary = members.find((x) => x.role === 'owner')?.name;
  return members.map((x) => ({
    name: x.name,
    role: x.role,
    online: Date.now() - x.seen < 30000,
    agents: [
      ...(x.name === primary ? enabledAgentNames(builtinAgents) : []),
      ...workers
        .filter((w) => same(w.member, x.name) && enabledAgentNames([w.agent]).length)
        .map((w) => w.agent),
    ],
  }));
}
export function associate(me, agent, member) {
  requireHuman(me);
  if (me.role !== 'owner') bad(403, '仅主持人可分配执行器');
  const w =
    typeof agent === 'string' &&
    one("SELECT name FROM persons WHERE name=? AND role='worker'", agent);
  if (!w) bad(400, '请选择已注册的朋友执行器');
  if (member == null || member === '')
    run('DELETE FROM room_worker_owner WHERE agent=?', w.name);
  else
    run(
      'INSERT INTO room_worker_owner VALUES(?,?) ON CONFLICT(agent) DO UPDATE SET member=excluded.member',
      w.name,
      human(member),
    );
  return { ok: true };
}
export function roomThreads(me) {
  requireHuman(me);
  const threads = rows(
    `SELECT t.*,meta.createdBy,meta.parentThread,meta.forkMessage,COALESCE(u.pinned,0) pinned,COALESCE(u.archived,0) archived
    FROM threads t LEFT JOIN room_thread_meta meta ON meta.thread=t.id LEFT JOIN room_thread_user u ON u.thread=t.id AND u.member=? ORDER BY t.rowid`,
    me.name,
  );
  const unread = new Map();
  for (const m of rows(
    `SELECT m.thread,m.text FROM messages m LEFT JOIN room_thread_user p ON p.member=? AND p.thread=m.thread
    LEFT JOIN room_message_meta meta ON meta.id=m.id
    WHERE m.id>MAX(COALESCE(p.lastRead,0),?) AND m.author<>? COLLATE NOCASE AND meta.origin IS NULL AND COALESCE(meta.withdrawn,0)=0`,
    me.name,
    baseline,
    me.name,
  )) {
    const e = unread.get(m.thread) || { unread: 0, mentioned: false };
    e.unread++;
    if (!e.mentioned)
      e.mentioned = Array.from(
        m.text.matchAll(/(?:^|[^\p{L}\p{N}_@.-])@([-_\p{L}\p{N}]+)/gu),
        (x) => x[1],
      ).some((n) => same(n, me.name));
    unread.set(m.thread, e);
  }
  return threads.map((t) => ({
    ...t,
    pinned: !!t.pinned,
    archived: !!t.archived,
    ...(unread.get(t.id) || { unread: 0, mentioned: false }),
  }));
}
export function validateReply(id, replyTo) {
  if (replyTo == null) return null;
  const reply = msg(num(replyTo));
  if (!reply || reply.thread !== id) bad(400, '只能引用当前讨论中的消息');
  if (reply.withdrawn) bad(409, '引用的消息已撤回');
  return reply.id;
}
export function linkReply(id, replyTo) {
  if (replyTo == null) return;
  const m = msg(num(id));
  if (!m) bad(404, '消息不存在');
  const target = validateReply(m.thread, replyTo);
  if (target >= m.id) bad(400, '只能引用此前的消息');
  if (m.replyTo != null && m.replyTo !== target) bad(409, '已有不同的引用关系');
  run(
    'INSERT INTO room_message_meta(id,replyTo) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET replyTo=excluded.replyTo',
    m.id,
    target,
  );
}
export function replyContext(id) {
  if (id == null) return null;
  const m = msg(num(id));
  if (!m || m.withdrawn || !m.replyTo) return null;
  const r = msg(m.replyTo);
  return r && r.thread === m.thread && !r.withdrawn
    ? { author: r.author, text: r.text }
    : null;
}
export function applyThreadAction(me, v) {
  requireHuman(me);
  const t = thread(v?.thread);
  switch (v.action) {
    case 'pin':
    case 'archive': {
      if (typeof v.value !== 'boolean') bad(400, '需要布尔值');
      const field = v.action === 'pin' ? 'pinned' : 'archived';
      run(
        `INSERT INTO room_thread_user(member,thread,${field}) VALUES(?,?,?) ON CONFLICT(member,thread) DO UPDATE SET ${field}=excluded.${field}`,
        me.name,
        t.id,
        Number(v.value),
      );
      return { ok: true };
    }
    case 'read': {
      const end =
        v.at == null
          ? one('SELECT MAX(id) id FROM messages WHERE thread=?', t.id).id || 0
          : num(v.at);
      if (end && !one('SELECT 1 AS ok FROM messages WHERE id=? AND thread=?', end, t.id))
        bad(400, '已读位置不在本讨论');
      run(
        'INSERT INTO room_thread_user(member,thread,lastRead) VALUES(?,?,?) ON CONFLICT(member,thread) DO UPDATE SET lastRead=MAX(lastRead,excluded.lastRead)',
        me.name,
        t.id,
        end,
      );
      return { ok: true };
    }
    case 'rename': {
      const creator = one(
        'SELECT createdBy FROM room_thread_meta WHERE thread=?',
        t.id,
      )?.createdBy;
      if (me.role !== 'owner' && !same(creator, me.name))
        bad(403, '仅创建人或主持人可改名');
      run('UPDATE threads SET title=? WHERE id=?', title(v.value), t.id);
      return { ok: true };
    }
    case 'fork':
      return tx(() => {
        const requested = v.at == null ? null : num(v.at),
          label = v.value == null ? null : title(v.value);
        if (
          v.nonce != null &&
          (typeof v.nonce !== 'string' || !v.nonce || v.nonce.length > 128)
        )
          bad(400, '无效的分支请求编号');
        const at =
          requested ?? one('SELECT MAX(id) id FROM messages WHERE thread=?', t.id).id;
        if (at && !one('SELECT id FROM messages WHERE id=? AND thread=?', at, t.id))
          bad(400, '分支起点不在此讨论');
        const sig = hash(JSON.stringify([t.id, v.nonce ? requested : at, label])),
          request = v.nonce ? 'nonce:' + v.nonce : 'auto:' + sig;
        const prior = one(
          'SELECT * FROM room_fork_receipts WHERE member=? AND request=?',
          me.name,
          request,
        );
        if (prior) {
          if (prior.signature !== sig) bad(409, '分支请求编号已使用');
          return {
            ...one(
              'SELECT thread AS id,parentThread,forkMessage FROM room_thread_meta WHERE thread=?',
              prior.id,
            ),
          };
        }
        const id = uid();
        run(
          'INSERT INTO threads VALUES(?,?)',
          id,
          label ?? t.title.slice(0, 74) + ' · 分支',
        );
        run('INSERT INTO room_thread_meta VALUES(?,?,?,?)', id, me.name, t.id, at);
        const mapping = new Map();
        for (const raw of rows(
          messageSelect + ' WHERE m.thread=? AND m.id<=? ORDER BY m.id',
          t.id,
          at ?? 0,
        )) {
          const m = expose(raw);
          const copy = Number(
            run(
              'INSERT INTO messages(thread,author,text,time,kind,nonce) VALUES(?,?,?,?,?,NULL)',
              id,
              m.author,
              m.text,
              m.time,
              m.kind,
            ).lastInsertRowid,
          );
          run(
            'INSERT INTO room_message_meta(id,origin,replyTo,withdrawn) VALUES(?,?,?,?)',
            copy,
            m.originMessage,
            mapping.get(m.replyTo) ?? null,
            Number(m.withdrawn),
          );
          mapping.set(m.id, copy);
        }
        run('INSERT INTO room_fork_receipts VALUES(?,?,?,?)', me.name, request, sig, id);
        return { id, parentThread: t.id, forkMessage: at };
      });
    default:
      bad(400, '未知讨论操作');
  }
}

export function withdraw(me, id, { manageFile = false } = {}) {
  requireHuman(me);
  return tx(() => {
    const m = msg(num(id));
    if (!m) bad(404, '消息不存在');
    const hostFile = manageFile && m.kind === 'file' && me.role === 'owner';
    if (
      m.inherited ||
      !['chat', 'file'].includes(m.kind) ||
      (!hostFile && !same(me.name, m.author))
    )
      bad(403, '只能撤回自己在原讨论发送的消息');
    if (m.withdrawn) return [];
    const active = [];
    // A withdrawal belongs to the original sender. Independent replies (including
    // completed AI results) keep their own text. Only tasks dispatched by this message
    // or a canonical copy lose their stored instruction and pending handoff.
    for (const { id } of rows(
      'SELECT ? AS id UNION SELECT id FROM room_message_meta WHERE origin=?',
      m.id,
      m.id,
    )) {
      run('UPDATE messages SET text=? WHERE id=?', tombstone, id);
      run(
        'INSERT INTO room_message_meta(id,withdrawn) VALUES(?,1) ON CONFLICT(id) DO UPDATE SET withdrawn=1',
        id,
      );
      for (const t of rows(
        "SELECT id FROM tasks WHERE source=? AND status IN ('queued','running','approval')",
        id,
      ))
        active.push(t.id);
      run(
        'DELETE FROM room_activity WHERE task IN (SELECT id FROM tasks WHERE source=?)',
        id,
      );
      run(
        "UPDATE tasks SET instruction=?,handoff=NULL,status=CASE WHEN status IN ('queued','running','approval') THEN 'cancelled' ELSE status END WHERE source=?",
        tombstone,
        id,
      );
    }
    return active;
  });
}
