'use strict';
const $ = (id) => document.getElementById(id);
const node = (tag, cls, value) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (value !== undefined) e.textContent = String(value);
  return e;
};
const svg = (id) => {
  const ns = 'http://www.w3.org/2000/svg',
    e = document.createElementNS(ns, 'svg'),
    use = document.createElementNS(ns, 'use');
  use.setAttribute('href', '#i-' + id);
  e.setAttribute('class', 'glyph');
  e.setAttribute('aria-hidden', 'true');
  e.append(use);
  return e;
};
const frag = new URLSearchParams(location.hash.slice(1));
let entryToken = frag.get('token');
if (frag.has('token')) {
  frag.delete('token');
  history.replaceState(
    null,
    '',
    location.pathname + location.search + (frag.size ? '#' + frag : ''),
  );
}
let state = null,
  selected = '',
  syncing = null,
  rendered = '',
  waiting = false,
  timer,
  toastTimer;
const drafts = new Map(),
  nonces = new Map(),
  settings = new Map();
let replyTo = null,
  identity = '',
  archiveView = false,
  readTimer = 0,
  readBusy = false;
const replies = new Map(),
  readMarks = new Map();
let activityStream = null;
const activityBuffer = new Map();
const streamedText = new Map();
function closeActivity(clear = false) {
  activityStream?.close();
  activityStream = null;
  if (clear) {
    activityBuffer.clear();
    streamedText.clear();
  }
}
const activeTask = (t) => ['queued', 'approval', 'running'].includes(t.status);
const validEntry = (e) =>
  Number.isSafeInteger(e?.seq) &&
  e.seq >= 0 &&
  ['action', 'commentary'].includes(e.kind) &&
  typeof e.label === 'string' &&
  !!e.label.trim();
function mergeEntries(first, second = []) {
  const seqs = new Map();
  for (const e of [...first, ...second])
    if (validEntry(e) && !seqs.has(e.seq)) seqs.set(e.seq, e);
  return [...seqs.values()].sort((a, b) => a.seq - b.seq).slice(-128);
}
const activityEntries = (t) =>
  mergeEntries(Array.isArray(t.activity) ? t.activity : [], activityBuffer.get(t.id));
function followActivity() {
  const active =
    state?.tasks.filter(
      (t) => t.thread === selected && activeTask(t) && t.source != null,
    ) || [];
  if (!active.length || !window.EventSource) {
    closeActivity();
    return;
  }
  if (activityStream) return;
  const thread = selected,
    viewer = identity;
  let stream;
  try {
    stream = new EventSource('/api/activity?thread=' + encodeURIComponent(thread));
  } catch {
    return;
  }
  activityStream = stream;
  stream.addEventListener('activity', (event) => {
    if (activityStream !== stream || identity !== viewer || selected !== thread) return;
    let v;
    try {
      v = JSON.parse(event.data);
    } catch {
      return;
    }
    if (v?.thread !== thread || !validEntry(v.entry)) return;
    const t = state?.tasks.find(
      (t) =>
        t.thread === thread &&
        t.id === v.task &&
        t.agent === v.agent &&
        t.source != null &&
        String(t.source) === String(v.source) &&
        activeTask(t),
    );
    if (!t || activityEntries(t).some((e) => e.seq === v.entry.seq)) return;
    activityBuffer.set(t.id, mergeEntries(activityBuffer.get(t.id) || [], [v.entry]));
    const pane = $('timeline'),
      near = paneEnd(pane),
      anchor = near ? null : scrollAnchor(pane);
    if (renderLive(state.tasks, v)) {
      if (near) pane.scrollTop = pane.scrollHeight;
      else restoreAnchor(pane, anchor);
      updateJump(!near);
    }
  });
  stream.addEventListener('room-text', (event) => {
    if (activityStream !== stream || identity !== viewer || selected !== thread) return;
    let packet;
    try {
      packet = JSON.parse(event.data);
    } catch {
      return;
    }
    const current = state?.tasks.find(
      (task) =>
        task.thread === thread &&
        task.id === packet.task &&
        task.agent === packet.agent &&
        task.source === packet.source &&
        activeTask(task),
    );
    if (!current || packet.thread !== thread || typeof packet.live?.text !== 'string')
      return;
    const snapshot = packet.live;
    if (
      !Number.isSafeInteger(snapshot.seq) ||
      snapshot.seq <= (streamedText.get(current.id)?.seq || 0)
    )
      return;
    streamedText.set(current.id, snapshot);
    const pane = $('timeline');
    const near = paneEnd(pane);
    const anchor = near ? null : scrollAnchor(pane);
    if (renderLive(state.tasks)) {
      if (near) pane.scrollTop = pane.scrollHeight;
      else restoreAnchor(pane, anchor);
      updateJump(!near);
    }
  });
  // The normal state poll remains active during EventSource reconnects.
}
const ss = {
  get(k) {
    try {
      return JSON.parse(sessionStorage.getItem(k));
    } catch {
      return null;
    }
  },
  set(k, v) {
    try {
      if (v === null) sessionStorage.removeItem(k);
      else sessionStorage.setItem(k, JSON.stringify(v));
    } catch {}
  },
};
const sk = (type, id = '') => 'room.chat.v2.' + JSON.stringify([identity, type, id]);
function persistDraft(id = selected) {
  if (!identity || !id) return;
  const text = id === selected ? $('draft').value : drafts.get(id) || '',
    ref = id === selected ? replyTo : replies.get(id);
  drafts.set(id, text);
  replies.set(id, ref);
  ss.set(sk('draft', id), text || ref ? { text, replyTo: ref } : null);
}
function setIdentity(name) {
  if (identity === name) return;
  closeActivity(true);
  resetLive();
  identity = name;
  selected = '';
  replyTo = null;
  drafts.clear();
  replies.clear();
  settings.clear();
  nonces.clear();
  readMarks.clear();
  $('draft').value = '';
  archiveView = false;
  rendered = '';
  toolKey = '';
  capSeq++;
  capPending = null;
  cap = null;
}
let toolKey = '',
  cap = null,
  capError = '',
  capTime = 0,
  capSeq = 0,
  capPending = null,
  toolPanel = '';
const dayFmt = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: 'long',
  day: 'numeric',
});
const timeFmt = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
function notice(msg, error = false) {
  clearTimeout(toastTimer);
  $('notice').textContent = msg;
  $('notice').dataset.error = String(error);
  $('notice').hidden = false;
  toastTimer = setTimeout(
    () => {
      $('notice').hidden = true;
    },
    error ? 7500 : 3000,
  );
}
async function api(path, body, raw = false) {
  const init = { credentials: 'same-origin', cache: 'no-store' };
  if (path.startsWith('tools?')) init.signal = AbortSignal.timeout(14000);
  if (body !== undefined) {
    init.method = 'POST';
    init.headers = {
      'Content-Type': raw ? 'application/octet-stream' : 'application/json',
    };
    init.body = raw ? body : JSON.stringify(body);
  }
  let r;
  try {
    r = await fetch('/api/' + path, init);
  } catch (ex) {
    throw Error(
      ex.name === 'TimeoutError'
        ? '执行器配置读取超时。'
        : '连接失败，请检查协作服务或网络连接。',
    );
  }
  let data;
  try {
    data = await r.json();
  } catch {
    data = {};
  }
  if (!r.ok) {
    const err = Error(
      data.error?.message ||
        (typeof data.error === 'string' ? data.error : null) ||
        data.message ||
        '请求失败（' + r.status + '）',
    );
    err.status = r.status;
    throw err;
  }
  return data;
}
function connection(ok) {
  $('connection').dataset.ok = String(ok);
  $('connection').lastElementChild.textContent = ok ? '已连接' : '连接中断';
}
function gate(msg = '使用管理员提供的令牌进入项目对话。', error = '') {
  closeActivity(true);
  resetLive();
  $('workspace').hidden = true;
  $('gate').hidden = false;
  $('gate-info').textContent = msg;
  $('gate-error').textContent = error;
  $('login-form').hidden = false;
  if ($('modal').open) $('modal').close();
  drawer();
  state = null;
  rendered = '';
  for (const id of ['messages', 'live-results', 'tasks', 'files']) {
    const section = $(id);
    section.replaceChildren();
    delete section.dataset.key;
  }
  toolKey = '';
  capSeq++;
  cap = null;
  capPending = null;
  settings.clear();
  window.roomFiles?.select('', null);
}
function sync() {
  if (syncing) return syncing;
  syncing = (async () => {
    try {
      const next = await api('state');
      setIdentity(next.me.name);
      const activeIds = new Set(next.tasks.filter(activeTask).map((task) => task.id));
      for (const id of streamedText.keys())
        if (!activeIds.has(id)) streamedText.delete(id);
      state = next;
      window.roomFiles?.select(selected, next.me.name);
      window.roomFiles?.sync(next.files);
      try {
        window.roomRelease?.(next.release, next.me.name);
      } catch {
        /* 更新提示不能阻断群聊 */
      }
      $('gate').hidden = true;
      $('workspace').hidden = false;
      connection(true);
      if (!selected || !next.threads.some((t) => t.id === selected)) {
        const prior = next.threads.find((t) => t.id === ss.get(sk('selected'))),
          fallback = next.threads.find((t) => !t.archived);
        select(prior?.id || fallback?.id || '', false);
      }
      for (const id of activityBuffer.keys())
        if (!next.tasks.some((t) => t.id === id && t.thread === selected))
          activityBuffer.delete(id);
      followActivity();
      const key = JSON.stringify([
        selected,
        next.me,
        next.members,
        next.agents,
        next.threads,
        next.messages,
        next.tasks,
        next.files,
      ]);
      if (key !== rendered) {
        render();
        rendered = key;
      }
      updateTools();
      queueRead();
      return true;
    } catch (err) {
      if (err.status === 401) {
        if (state) {
          persistDraft();
          setIdentity('');
        }
        gate();
      } else if (state) {
        connection(false);
      } else gate('无法读取工作区。请确认服务已启动。', err.message);
      return false;
    } finally {
      syncing = null;
    }
  })();
  return syncing;
}
async function refreshAfterWrite() {
  if (syncing) await syncing;
  return sync();
}
async function login(token) {
  $('login-form').querySelector('button').disabled = true;
  try {
    await api('login', { token });
    $('token').value = '';
    $('gate-error').textContent = '';
    await refreshAfterWrite();
  } catch (err) {
    gate('请检查访问令牌后重试。', err.message);
  } finally {
    $('login-form').querySelector('button').disabled = false;
  }
}
$('login-form').onsubmit = (e) => {
  e.preventDefault();
  login($('token').value.trim());
};
function select(id, paint = true) {
  if (id !== selected) closeActivity(true);
  if (selected) persistDraft();
  selected = id;
  window.roomFiles?.select(id, identity);
  const saved = ss.get(sk('draft', id));
  $('draft').value =
    drafts.get(id) ?? (typeof saved?.text === 'string' ? saved.text : '');
  replyTo = replies.has(id) ? replies.get(id) : (saved?.replyTo ?? null);
  ss.set(sk('selected'), id || null);
  if (id) {
    archiveView = !!state?.threads.find((t) => t.id === id)?.archived;
  }
  closeMentions();
  rendered = '';
  updateTools();
  paintReply();
  queueRead();
  followActivity();
  if (paint && state) {
    render(true);
    drawer();
  }
}
function initials(n) {
  return Array.from(String(n || '?'))
    .slice(0, 2)
    .join('')
    .toUpperCase();
}
function face(n) {
  const e = node('span', 'face', initials(n));
  e.setAttribute('aria-hidden', 'true');
  e.dataset.tone = String(
    Array.from(String(n)).reduce((s, c) => s + c.codePointAt(0), 0) % 5,
  );
  return e;
}
function empty(txt) {
  return node('p', 'empty-row', txt);
}
function newButton(txt, cls, action) {
  const e = node('button', cls, txt);
  e.type = 'button';
  e.onclick = action;
  return e;
}
function fileIds(m) {
  return [
    ...new Set(
      [...(Array.isArray(m.fileIds) ? m.fileIds : []), m.fileId]
        .filter((id) => id != null)
        .map(String),
    ),
  ];
}
const responseKey = (type, id) => sk('output', [selected, type, id]);
const outcomes = {
  running: '进行中',
  ok: '成功',
  error: '失败',
  cancelled: '已取消',
  partial: '部分完成',
  unknown: '状态未知',
};
function actionRows(entries) {
  const rows = [],
    calls = new Map();
  for (const e of entries) {
    if (e.type === 'tool.start' && e.callId) calls.set(e.callId, rows.length);
    if (e.type === 'tool.end' && e.callId && calls.has(e.callId)) {
      const i = calls.get(e.callId),
        begin = rows[i];
      calls.delete(e.callId);
      rows[i] = { ...begin, ...e, path: e.path || begin.path };
      continue;
    }
    rows.push(e);
  }
  return rows;
}
function artifactIds(entries) {
  return [
    ...new Set(
      entries
        .filter((e) => e.type === 'artifact' && typeof e.fileId === 'string')
        .map((e) => e.fileId),
    ),
  ];
}
function artifactFiles(entries) {
  const ids = new Set(artifactIds(entries));
  return ids.size
    ? (state?.files || []).filter((f) => f.thread === selected && ids.has(String(f.id)))
    : [];
}
function activityView(t, entries, live) {
  const box = live
    ? node('section', 'task-activity activity-live')
    : window.roomFormat.disclosure(
        'task-activity',
        sk('activity', [selected, t.id]),
        '处理记录 · ' + entries.length + ' 项',
      );
  if (live) {
    box.setAttribute('aria-label', '当前处理记录');
  }
  const list = node('ol', 'activity-list');
  for (const e of actionRows(entries)) {
    const li = node('li', 'activity-entry ' + e.kind),
      label = node('span', 'activity-label', e.label);
    li.dataset.seq = e.seq;
    let outcome = e.outcome;
    if (!live && outcome === 'running') {
      // Lifecycle start rows mark a timestamp. An unmatched action has no known result.
      outcome = e.type === 'session.start' || e.type === 'model.start' ? null : 'unknown';
    }
    if (outcome && Object.hasOwn(outcomes, outcome)) {
      li.dataset.outcome = outcome;
      label.append(node('small', 'activity-outcome', outcomes[outcome]));
    }
    if (typeof e.path === 'string' && e.path)
      label.append(node('code', 'activity-path', e.path));
    li.append(node('span', 'activity-marker'), label);
    const dt = new Date(e.time);
    if (e.time && Number.isFinite(dt.valueOf())) {
      const time = node('time', '', timeFmt.format(dt));
      time.dateTime = dt.toISOString();
      li.append(time);
    }
    list.append(li);
  }
  box.append(list);
  return box;
}
// Live cards survive polling and are scoped to the current member and thread.
const liveCards = new Map();
let liveScope = '',
  historyScope = '';
function resetLive() {
  liveCards.clear();
  liveScope = '';
  historyScope = '';
  $('live-results').replaceChildren();
  delete $('live-results').dataset.key;
}
function renderLive(tasks, incoming = null) {
  const log = $('live-results'),
    scope = JSON.stringify([identity, selected]);
  if (scope !== liveScope) {
    log.replaceChildren();
    liveCards.clear();
    liveScope = scope;
  }
  const active = new Set();
  let changed = false;
  for (const t of tasks) {
    if (t.thread !== selected || !activeTask(t)) continue;
    const entries = activityEntries(t),
      files = artifactFiles(entries);
    const latest = streamedText.get(t.id);
    const value = latest && latest.seq >= (t.live?.seq || 0) ? latest : t.live || {};
    if (!entries.length && !value.text?.trim() && !value.summary?.trim()) continue;
    active.add(t.id);
    let c = liveCards.get(t.id);
    if (!c) {
      const row = node('article', 'msg agent-message live-card'),
        body = node('div', 'msg-main'),
        meta = node('div', 'msg-meta');
      row.dataset.taskId = t.id;
      const tag = node('span', 'msg-tag stream-phase');
      meta.append(node('strong', '', t.agent), tag);
      c = {
        row,
        tag,
        actions: node('div', 'live-actions'),
        files: node('div', 'live-files'),
        output: node('div', 'live-output'),
      };
      body.append(meta, c.actions, c.files, c.output);
      row.append(face(t.agent), body);
      liveCards.set(t.id, c);
      log.append(row);
      changed = true;
    }
    const phase = value.text || value.summary ? '正在生成' : '正在处理';
    if (c.tag.textContent !== phase) c.tag.textContent = phase;
    const actionsKey = JSON.stringify(entries),
      filesKey = JSON.stringify(files);
    if (c.actionsKey !== actionsKey) {
      c.actionsKey = actionsKey;
      changed = true;
      if (entries.length) {
        const view = activityView(t, entries, true),
          list = view.querySelector('ol'),
          old = c.actions.querySelector('ol');
        if (old) {
          const cached = new Map([...old.children].map((li) => [li.dataset.seq, li]));
          let index = 0;
          for (const li of [...list.children]) {
            const keep = cached.get(li.dataset.seq),
              next = keep && keep.isEqualNode(li) ? keep : li;
            const at = old.children[index++];
            if (next !== at) old.insertBefore(next, at || null);
            if (keep && keep !== next) keep.remove();
            cached.delete(li.dataset.seq);
          }
          for (const li of cached.values()) li.remove();
        } else c.actions.replaceChildren(view);
        if (incoming?.task === t.id) {
          const li = c.actions.querySelector('[data-seq="' + incoming.entry.seq + '"]');
          window.roomFormat.reveal(li);
        }
      } else c.actions.replaceChildren();
    }
    if (c.filesKey !== filesKey) {
      c.filesKey = filesKey;
      changed = true;
      c.files.replaceChildren(
        ...(window.roomFiles?.card ? files.map((f) => window.roomFiles.card(f)) : []),
      );
    }
    if (c.text !== value.text || c.summary !== value.summary) {
      changed = true;
      c.text = value.text;
      c.summary = value.summary;
      window.roomFormat.updateLive(
        c.output,
        value.text,
        value.summary,
        responseKey('task', t.id),
      );
    }
  }
  for (const [id, c] of liveCards)
    if (!active.has(id)) {
      c.row.remove();
      liveCards.delete(id);
      changed = true;
    }
  return changed;
}
const paneEnd = (pane) => pane.scrollHeight - pane.scrollTop - pane.clientHeight <= 48;
const jumpShelf = node('div', 'jump-shelf'),
  jumpLatest = newButton('↓  回到最新', 'jump-latest', () => {
    const pane = $('timeline');
    pane.scrollTo({
      top: pane.scrollHeight,
      behavior: window.roomFormat.canMove() ? 'smooth' : 'instant',
    });
    pane.focus({ preventScroll: true });
  });
jumpLatest.id = 'jump-latest';
jumpLatest.hidden = true;
jumpShelf.append(jumpLatest);
$('timeline').after(jumpShelf);
function updateJump(fresh = false) {
  const pane = $('timeline');
  jumpLatest.hidden = !selected || paneEnd(pane);
  if (jumpLatest.hidden) {
    jumpLatest.textContent = '↓  回到最新';
    delete jumpLatest.dataset.new;
  } else if (fresh) {
    jumpLatest.textContent = '↓  查看新动态';
    jumpLatest.dataset.new = 'true';
  }
}
$('timeline').addEventListener('scroll', () => updateJump(), { passive: true });
if ('ResizeObserver' in window)
  new ResizeObserver(() => updateJump()).observe($('timeline'));
function scrollAnchor(pane) {
  const bounds = pane.getBoundingClientRect(),
    hit = document
      .elementFromPoint(bounds.left + bounds.width / 2, bounds.top + 5)
      ?.closest('[data-mid],[data-task-id]');
  if (!hit || !pane.contains(hit)) return null;
  const selector =
    hit.dataset.mid != null
      ? '[data-mid="' + CSS.escape(hit.dataset.mid) + '"]'
      : '[data-task-id="' + CSS.escape(hit.dataset.taskId) + '"]';
  return { selector, y: hit.getBoundingClientRect().top };
}
function restoreAnchor(pane, anchor) {
  const el = anchor && pane.querySelector(anchor.selector);
  if (el) pane.scrollTop += el.getBoundingClientRect().top - anchor.y;
}
function render(forceScroll = false) {
  const { me, agents, threads, messages, tasks, files } = state;
  $('my-name').textContent = me.name;
  $('my-initial').textContent = initials(me.name);
  $('my-role').textContent = me.role === 'owner' ? '工作区管理员' : '项目成员';
  $('invite').hidden = me.role !== 'owner';
  $('agent-manage').hidden = me.role !== 'owner';
  renderThreads(threads);
  const current = threads.find((x) => x.id === selected);
  $('thread-title').textContent = current?.title || '项目对话';
  document.querySelector('.breadcrumb').textContent = current?.parentThread
    ? '项目分支 / ' +
      (threads.find((t) => t.id === current.parentThread)?.title || '原项目')
    : '工作区 / 项目对话';
  $('draft').disabled = !selected;
  $('attach').disabled = !selected;
  $('mention').disabled = !selected;
  sendState();
  const pane = $('timeline'),
    near = paneEnd(pane),
    scope = JSON.stringify([identity, selected]),
    same = scope === historyScope,
    anchor = near || !same ? null : scrollAnchor(pane);
  const liveFocus = $('live-results').contains(document.activeElement)
    ? document.activeElement?.closest('[data-fold-key]')?.dataset.foldKey
    : null;
  const rows = messages.filter((x) => x.thread === selected),
    log = $('messages'),
    children = [];
  const ids = new Set(rows.flatMap(fileIds)),
    fileMap = new Map(files.map((f) => [String(f.id), f]));
  const records = tasks
    .filter((t) => t.thread === selected && !activeTask(t) && t.source != null)
    .map((t) => ({ t, entries: activityEntries(t) }));
  const logKey = JSON.stringify([
    selected,
    rows,
    me.name,
    agents.map((a) => a.name),
    [...ids].map((id) => fileMap.get(id)),
    records.map(({ t, entries }) => [
      t.id,
      t.source,
      t.agent,
      t.status,
      entries,
      artifactFiles(entries),
    ]),
  ]);
  const liveChanged = renderLive(tasks);
  if (log.dataset.key !== logKey) {
    const restoreFocus = window.roomFormat.rememberIn(log);
    const prior = same
        ? new Set([...log.querySelectorAll('[data-mid]')].map((r) => r.dataset.mid))
        : null,
      arrivals = [];
    historyScope = scope;
    const byResult = new Map(),
      claimed = new Set(),
      unlinked = new Map();
    // Old servers omit taskId. Associate only a single unambiguous source/agent pair.
    const results = rows.filter(
      (m) => !m.inherited && m.replyTo != null && ['result', 'error'].includes(m.kind),
    );
    const pair = (agent, source) => JSON.stringify([agent, String(source)]),
      resultCounts = new Map(),
      tasksByPair = new Map();
    for (const m of results) {
      const k = pair(m.author, m.replyTo);
      resultCounts.set(k, (resultCounts.get(k) || 0) + 1);
    }
    for (const r of records) {
      const k = pair(r.t.agent, r.t.source);
      if (!tasksByPair.has(k)) tasksByPair.set(k, []);
      tasksByPair.get(k).push(r);
    }
    for (const m of results) {
      const k = pair(m.author, m.replyTo),
        matches = tasksByPair.get(k) || [];
      const record =
        m.taskId != null
          ? matches.find(({ t }) => t.id === m.taskId)
          : matches.length === 1 && resultCounts.get(k) === 1
            ? matches[0]
            : null;
      if (record) {
        byResult.set(m.id, record);
        claimed.add(record.t.id);
      }
    }
    for (const r of records)
      if (!claimed.has(r.t.id) && r.entries.length) {
        const k = String(r.t.source);
        if (!unlinked.has(k)) unlinked.set(k, []);
        unlinked.get(k).push(r);
      }
    const map = new Map(rows.map((m) => [String(m.id), m])),
      childrenById = new Map();
    for (const item of rows) {
      if (item.replyTo != null) {
        const k = String(item.replyTo);
        if (!childrenById.has(k)) childrenById.set(k, []);
        childrenById.get(k).push(item);
      }
    }
    let prevDay = '',
      prevAuthor = '';
    for (const m of rows) {
      const dt = new Date(m.time),
        valid = Number.isFinite(dt.valueOf()),
        day = valid ? dayFmt.format(dt) : '';
      if (day && day !== prevDay) {
        children.push(node('div', 'day', day));
        prevDay = day;
        prevAuthor = '';
      }
      const row = node('article', 'msg'),
        body = node('div', 'msg-main'),
        meta = node('div', 'msg-meta'),
        record = byResult.get(m.id),
        modelOutput = isModelOutput(m);
      meta.append(node('strong', '', m.author));
      if (m.author === me.name) meta.append(node('span', 'msg-tag', '我'));
      else if (agents.some((a) => a.name === m.author))
        meta.append(node('span', 'msg-tag', '智能体'));
      if (valid) {
        const stamp = node('time', '', timeFmt.format(dt));
        stamp.dateTime = dt.toISOString();
        stamp.title = dt.toLocaleString('zh-CN');
        meta.append(stamp);
      }
      row.classList.toggle(
        'agent-message',
        m.kind === 'result' || agents.some((a) => a.name === m.author),
      );
      row.classList.toggle('continuation', prevAuthor === m.author);
      prevAuthor = m.author;
      row.dataset.mid = m.id;
      row.tabIndex = -1;
      if (m.inherited) meta.append(node('span', 'msg-tag', '分支副本'));
      if (!m.withdrawn && modelOutput)
        meta.append(
          node(
            'span',
            'msg-tag',
            m.invalidDelivery
              ? '交付无效'
              : statuses[record?.t.status] || (m.kind === 'error' ? '失败' : '已回复'),
          ),
        );
      const more = newButton('⋯', 'msg-more', () => messageMenu(m));
      more.title = '消息操作';
      more.setAttribute('aria-label', '消息操作 · ' + m.author);
      meta.append(more);
      row.oncontextmenu = (e) => {
        if (window.getSelection()?.toString()) return;
        e.preventDefault();
        messageMenu(m);
      };
      body.append(meta);
      if (m.replyTo != null) {
        const original = map.get(String(m.replyTo)),
          q = newButton(
            original ? original.author + ' · ' + snippet(original) : '原消息不可用',
            'quote-link',
            () => jumpTo(original?.id),
          );
        q.disabled = !original || !!original.withdrawn;
        body.append(q);
      }
      if (m.invalidDelivery) body.append(node('p', 'invalid-delivery', m.text));
      else if (!m.withdrawn && modelOutput) {
        const taskId = m.taskId ?? record?.t.id,
          key =
            taskId == null ? responseKey('message', m.id) : responseKey('task', taskId);
        body.append(
          window.roomFormat.response(
            m.text,
            m.kind === 'result' ? m.reasoningSummary : null,
            key,
          ),
        );
      } else
        body.append(
          node(
            'p',
            m.withdrawn ? 'withdrawn' : '',
            m.withdrawn ? '此消息已撤回' : m.text,
          ),
        );
      if (!m.withdrawn) {
        if (record?.entries.length)
          body.append(activityView(record.t, record.entries, false));
        for (const { t, entries } of unlinked.get(String(m.id)) || []) {
          const section = node('section', 'task-unlinked');
          section.append(
            node('strong', '', '@' + t.agent + ' · ' + (statuses[t.status] || t.status)),
            activityView(t, entries, false),
          );
          body.append(section);
          if (window.roomFiles?.card)
            for (const file of artifactFiles(entries))
              body.append(window.roomFiles.card(file));
        }
        if (Array.isArray(m.plugins) && m.plugins.length) {
          const labels = node('div', 'msg-plugins');
          for (const p of m.plugins) {
            if (typeof p === 'string' && p)
              labels.append(node('span', 'msg-tag', '插件 · ' + p));
          }
          body.append(labels);
        }
        const cardIds = new Set([
          ...fileIds(m),
          ...(record ? artifactFiles(record.entries).map((f) => String(f.id)) : []),
        ]);
        for (const id of cardIds) {
          const file = fileMap.get(id);
          if (file && window.roomFiles?.card) body.append(window.roomFiles.card(file));
        }
      }
      const responses = childrenById.get(String(m.id));
      if (responses?.length) {
        body.append(
          newButton(responses.length + ' 条回复', 'reply-count', () =>
            showReplies(m, responses),
          ),
        );
      }
      row.append(face(m.author), body);
      children.push(row);
      if (prior && !prior.has(String(m.id))) {
        row.dataset.arrival = modelOutput ? 'result' : 'message';
        arrivals.push(row);
      }
    }
    if (!rows.length) {
      const zero = node('div', 'empty-chat'),
        icon = node('div', 'empty-icon');
      icon.append(svg('chat'));
      zero.append(
        icon,
        node('h2', '', selected ? '开始这段对话' : '还没有项目对话'),
        node(
          'p',
          '',
          selected
            ? '发送第一条消息，或在开头写 @名字 指派任务。'
            : '点击对话列表中的 ＋ 创建第一段对话。',
        ),
      );
      children.push(zero);
    }
    log.replaceChildren(...children);
    log.dataset.key = logKey;
    restoreFocus();
    if (liveFocus && document.activeElement === document.body)
      log
        .querySelector('details[data-fold-key="' + CSS.escape(liveFocus) + '"]>summary')
        ?.focus({ preventScroll: true });
    if (near || forceScroll || !same) pane.scrollTop = pane.scrollHeight;
    else restoreAnchor(pane, anchor);
    if (near && same) for (const row of arrivals.slice(-3)) window.roomFormat.reveal(row);
    updateJump(!near && !!arrivals.length);
    paintReply();
    queueRead();
  } else if (forceScroll || (liveChanged && near)) {
    pane.scrollTop = pane.scrollHeight;
    updateJump();
  } else if (liveChanged) {
    restoreAnchor(pane, anchor);
    updateJump(true);
  }
  renderPeople(agents);
  const ts = tasks.filter((t) => t.thread === selected);
  $('task-count').textContent = ts.length + ' 项';
  $('tasks').replaceChildren(
    ...(ts.length ? ts.map(taskRow) : [empty('在消息开头写 @名字 即可派工。')]),
  );
  const fs = files.filter((f) => f.thread === selected);
  $('file-count').textContent = fs.length + ' 个';
  $('files').replaceChildren(
    ...(fs.length
      ? fs.map((f) => {
          if (window.roomFiles?.card) return window.roomFiles.card(f, { compact: true });
          const a = node('a', 'file'),
            info = node('div');
          a.href = '/api/files/' + encodeURIComponent(f.id);
          a.download = f.name;
          a.title = '下载 ' + f.name;
          info.append(
            node('strong', 'file-name', f.name),
            node('small', '', size(f.size)),
          );
          a.append(svg('file'), info, svg('down'));
          return a;
        })
      : [empty('上传文件后，成员可在这里下载。')]),
  );
}
function renderThreads(threads) {
  const archived = threads.filter((t) => t.archived).length;
  $('tab-active').setAttribute('aria-pressed', String(!archiveView));
  $('tab-archived').setAttribute('aria-pressed', String(archiveView));
  $('tab-archived').textContent = archived ? '已归档 ' + archived : '已归档';
  const list = threads
    .filter((t) => !!t.archived === archiveView)
    .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
  const els = list.map((t) => {
    const row = node('div', 'thread-row'),
      b = newButton('', 'thread', () => select(t.id)),
      ops = newButton('⋯', 'thread-more', () => threadMenu(t));
    b.setAttribute('aria-current', String(t.id === selected));
    b.title = t.title;
    b.setAttribute(
      'aria-label',
      (t.pinned ? '已置顶，' : '') +
        t.title +
        (t.mentioned ? '，有人提及你' : t.unread ? '，有未读消息' : ''),
    );
    b.append(
      node('span', 'hash', t.parentThread ? '⑂' : '#'),
      node('span', 'thread-label', t.title),
    );
    if (t.pinned) b.append(node('small', 'pin-label', '置顶'));
    if (t.mentioned || t.unread) {
      const n = node(
        'span',
        t.mentioned ? 'unread mentioned' : 'unread',
        t.mentioned
          ? '@'
          : String(t.unread === true ? '' : t.unread > 99 ? '99+' : t.unread),
      );
      n.title = t.mentioned ? '有人提及你' : '未读消息';
      b.append(n);
    }
    ops.setAttribute('aria-label', '项目操作 · ' + t.title);
    ops.title = '项目操作';
    row.append(b, ops);
    row.oncontextmenu = (e) => {
      e.preventDefault();
      threadMenu(t);
    };
    return row;
  });
  $('threads').replaceChildren(
    ...(els.length
      ? els
      : [
          node(
            'p',
            'nav-empty',
            archiveView ? '没有已归档的项目。' : '暂无进行中的项目。',
          ),
        ]),
  );
}
for (const [id, value] of [
  ['tab-active', false],
  ['tab-archived', true],
])
  $(id).onclick = () => {
    archiveView = value;
    if (state) renderThreads(state.threads);
  };
async function threadAction(t, action, value, at) {
  const data = await api('thread-action', {
    thread: t.id,
    action,
    ...(value !== undefined ? { value } : {}),
    ...(at != null ? { at } : {}),
  });
  await refreshAfterWrite();
  if (action === 'fork' && data.id) select(data.id);
  if (action === 'archive' && t.id === selected) {
    if (value) {
      select(state.threads.find((v) => !v.archived)?.id || '');
      archiveView = false;
    } else select(t.id);
    renderThreads(state.threads);
  }
  return data;
}
function quickMenu(title, subtitle) {
  const b = modal(title),
    wrap = node('div', 'tool-sheet'),
    group = node('div', 'tool-group');
  if (subtitle) wrap.append(node('p', 'tool-caption', subtitle));
  wrap.append(group);
  b.append(wrap);
  return group;
}
function runMenu(fn, ok) {
  const group = $('modal-body').firstElementChild;
  return async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await fn();
      if (group?.isConnected) $('modal').close();
      if (ok) notice(ok);
    } catch (ex) {
      notice(ex.message, true);
      btn.disabled = false;
    }
  };
}
function threadMenu(t) {
  const parent = state.threads.find((x) => x.id === t.parentThread),
    g = quickMenu(
      t.title,
      t.parentThread ? '分支来源：' + (parent?.title || '原项目') : '项目操作',
    );
  toolRow(
    g,
    t.pinned ? '取消置顶' : '置顶项目',
    '仅对我生效',
    runMenu(() => threadAction(t, 'pin', !t.pinned)),
  );
  toolRow(
    g,
    t.archived ? '恢复项目' : '归档项目',
    '仅对我生效',
    runMenu(() => threadAction(t, 'archive', !t.archived)),
  );
  if (state.me.role === 'owner' || t.createdBy === state.me.name)
    toolRow(g, '重命名', '所有成员可见', () => nameDialog(t, 'rename'));
  toolRow(g, '创建分支', '从当前项目分出', () => nameDialog(t, 'fork'));
}
function nameDialog(t, action, at) {
  const fork = action === 'fork',
    { form, err } = formModal(fork ? '创建项目分支' : '重命名项目'),
    inp = node('input'),
    btn = node('button', 'primary', fork ? '创建分支' : '保存名称');
  inp.id = 'change-title';
  inp.required = true;
  inp.maxLength = 80;
  inp.value = fork ? t.title.slice(0, 70) + ' · 分支' : t.title;
  field(form, '项目名称', inp);
  form.append(
    node(
      'p',
      'help',
      fork
        ? at != null
          ? '将此消息及此前历史复制到新分支。'
          : '将当前项目的聊天历史复制到新分支。'
        : '名称更新对所有成员可见。',
    ),
    err,
    btn,
  );
  inp.focus();
  inp.select();
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!inp.value.trim()) return;
    btn.disabled = true;
    try {
      await threadAction(t, action, inp.value.trim(), at);
      if (form.isConnected) $('modal').close();
    } catch (ex) {
      err.textContent = ex.message;
      btn.disabled = false;
    }
  };
}
function insertMention(name, agent) {
  if (!selected) {
    notice('请先选择项目。', true);
    return;
  }
  if ($('modal').open) $('modal').close();
  drawer();
  closeMentions();
  const d = $('draft'),
    v = d.value;
  if (agent) {
    const prev = target();
    d.value =
      '@' +
      name +
      ' ' +
      (prev ? v.trimStart().replace(/^@[-_\p{L}\p{N}]+\s*/u, '') : v.trimStart());
  } else {
    d.value = v + (v && !/\s$/u.test(v) ? ' ' : '') + '@' + name + ' ';
  }
  d.focus();
  d.setSelectionRange(d.value.length, d.value.length);
  d.dispatchEvent(new Event('input'));
}
function renderPeople(agents) {
  const members = state.members || [],
    byAgent = new Map(agents.map((a) => [a.name, a])),
    assigned = new Set(),
    content = [];
  const agentLine = (a, member) => {
    const b = newButton('', 'person-line agent-line', () => personMenu(a, true, member)),
      txt = node('span', 'person-text');
    txt.append(
      node('strong', '', a.name),
      node(
        'small',
        '',
        [a.online === null ? '本机配置' : a.online ? '在线' : '离线', a.machine || '']
          .filter(Boolean)
          .join(' · '),
      ),
    );
    b.append(
      node(
        'i',
        'presence' + (a.online === true ? ' online' : a.online === null ? ' local' : ''),
      ),
      txt,
      node('span', 'person-more', '⋯'),
    );
    b.oncontextmenu = (e) => {
      e.preventDefault();
      personMenu(a, true, member);
    };
    return b;
  };
  for (const m of members) {
    const block = node('div', 'person-block'),
      b = newButton('', 'person-line', () => personMenu(m, false)),
      txt = node('span', 'person-text');
    txt.append(
      node('strong', '', m.name),
      node(
        'small',
        '',
        [
          m.role === 'owner' ? '管理员' : '成员',
          m.online === true ? '在线' : m.online === false ? '离线' : '',
        ]
          .filter(Boolean)
          .join(' · '),
      ),
    );
    b.append(face(m.name), txt, node('span', 'person-more', '⋯'));
    b.oncontextmenu = (e) => {
      e.preventDefault();
      personMenu(m, false);
    };
    block.append(b);
    for (const name of m.agents || []) {
      assigned.add(name);
      const a = byAgent.get(name);
      if (a) block.append(agentLine(a, m.name));
    }
    content.push(block);
  }
  const rest = agents.filter((a) => !assigned.has(a.name));
  if (rest.length) {
    if (members.length) content.push(node('p', 'person-heading', '未分配的智能体'));
    content.push(...rest.map((a) => agentLine(a, '')));
  }
  $('agent-count').textContent = members.length
    ? members.length + ' 人 · ' + agents.length + ' 个智能体'
    : agents.length + ' 个智能体';
  $('agents').replaceChildren(
    ...(content.length ? content : [empty('暂无成员或智能体。')]),
  );
}
function personMenu(p, isAgent, member = '') {
  const g = quickMenu(
    p.name,
    isAgent
      ? member
        ? '所属成员：' + member
        : '未分配的智能体'
      : p.role === 'owner'
        ? '工作区管理员'
        : '项目成员',
  );
  toolRow(
    g,
    isAgent ? '指派任务' : '提及成员',
    '@' + p.name,
    () => insertMention(p.name, isAgent),
    !selected,
  );
  if (!isAgent)
    for (const name of p.agents || [])
      toolRow(
        g,
        '指派给 @' + name,
        '所属智能体',
        () => insertMention(name, true),
        !selected,
      );
  if (
    isAgent &&
    state.me.role === 'owner' &&
    p.online !== null &&
    (state.members || []).length
  )
    toolRow(g, '设置所属成员', '仅管理员', () => associate(p, member));
}

function openAgentManager() {
  if (state?.me.role !== 'owner') return;
  const body = modal('智能体管理'),
    sheet = node('div', 'tool-sheet');
  body.append(sheet);
  for (const agent of state.agentStatuses || []) {
    const group = node('div', 'tool-group');
    toolRow(
      group,
      '@' + agent.name,
      agent.disabled
        ? '已停用'
        : agent.name === 'codex'
          ? '基础执行器'
          : '已启用',
      () => agentAvailabilityForm(agent),
      agent.name === 'codex',
    );
    sheet.append(group);
  }
  const history = node('div', 'tool-caption');
  history.append(node('strong', '', '最近操作'));
  for (const event of state.agentEvents || []) {
    const item = node('p');
    item.textContent =
      new Date(event.time).toLocaleString() +
      '　' +
      event.operator +
      (event.action === 'disable' ? ' 停用 ' : ' 启用 ') +
      '@' +
      event.agent +
      '：' +
      event.reason;
    history.append(item);
  }
  if (!(state.agentEvents || []).length) history.append(node('p', '', '暂无操作记录。'));
  body.append(history);
}

function agentAvailabilityForm(agent) {
  const nextEnabled = agent.disabled,
    title = nextEnabled ? '启用 @' + agent.name : '停用 @' + agent.name,
    { form, err } = formModal(title),
    reason = node('input'),
    button = node('button', 'primary', nextEnabled ? '确认启用' : '确认停用');
  reason.id = 'agent-availability-reason';
  reason.required = true;
  reason.maxLength = 200;
  reason.placeholder = nextEnabled ? '例如：上游服务已恢复' : '例如：上游服务不可用';
  field(form, '操作原因', reason);
  form.append(err, button);
  reason.focus();
  form.onsubmit = async (event) => {
    event.preventDefault();
    button.disabled = true;
    try {
      await api('agent-availability', {
        agent: agent.name,
        enabled: nextEnabled,
        reason: reason.value,
      });
      await refreshAfterWrite();
      openAgentManager();
    } catch (error) {
      err.textContent = error.message;
      button.disabled = false;
    }
  };
}

$('agent-manage').onclick = openAgentManager;
function associate(p, current) {
  const { form, err } = formModal('设置所属成员'),
    sel = node('select'),
    btn = node('button', 'primary', '保存归属');
  sel.id = 'associate-member';
  const none = node('option', '', '未分配');
  none.value = '';
  sel.append(none);
  for (const m of state.members || []) {
    const o = node('option', '', m.name);
    o.value = m.name;
    sel.append(o);
  }
  sel.value = current || '';
  field(form, '@' + p.name + ' 的所属成员', sel);
  form.append(err, btn);
  form.onsubmit = async (e) => {
    e.preventDefault();
    btn.disabled = true;
    try {
      await api('associate', { agent: p.name, member: sel.value || null });
      await refreshAfterWrite();
      if (form.isConnected) $('modal').close();
    } catch (ex) {
      btn.disabled = false;
      err.textContent = ex.message;
    }
  };
}
function isModelOutput(m) {
  return (
    m.kind === 'result' ||
    (['error', 'chat'].includes(m.kind) &&
      (m.taskId != null || state?.agents.some((a) => a.name === m.author)))
  );
}
function snippet(m) {
  return m.withdrawn
    ? '此消息已撤回'
    : m.invalidDelivery
      ? '历史交付无效'
      : isModelOutput(m)
        ? '智能体回答'
        : String(m.text || '')
            .replace(/\s+/gu, ' ')
            .trim()
            .slice(0, 100) || '空消息';
}
function setReply(id) {
  replyTo = id;
  persistDraft();
  paintReply();
  $('draft').focus();
}
function paintReply() {
  const p = $('reply-preview');
  p.hidden = replyTo == null;
  if (p.hidden) return;
  const m = state?.messages.find(
    (v) => v.thread === selected && String(v.id) === String(replyTo),
  );
  const label = node(
      'span',
      '',
      '回复 ' + (m ? m.author + ' · ' + snippet(m) : '原消息不可用'),
    ),
    cancel = newButton('×', 'icon', () => setReply(null));
  cancel.setAttribute('aria-label', '取消引用');
  p.replaceChildren(label, cancel);
}
function jumpTo(id) {
  if (id == null) return;
  if ($('modal').open) $('modal').close();
  const row = [...$('messages').querySelectorAll('[data-mid]')].find(
    (e) => e.dataset.mid === String(id),
  );
  if (!row) return;
  row.scrollIntoView({ block: 'center' });
  row.focus({ preventScroll: true });
  row.classList.add('jumped');
  setTimeout(() => row.classList.remove('jumped'), 1400);
  queueRead();
}
function showReplies(m, rows) {
  const g = quickMenu(rows.length + ' 条回复', m.author + ' · ' + snippet(m));
  for (const r of rows) toolRow(g, r.author, snippet(r), () => jumpTo(r.id));
}
function messageMenu(m) {
  const g = quickMenu('消息操作', m.author + ' · ' + snippet(m)),
    t = state.threads.find((t) => t.id === m.thread);
  if (!m.withdrawn)
    toolRow(
      g,
      fileIds(m).length ? '引用附件并回复' : '引用回复',
      '在输入框中引用',
      () => {
        $('modal').close();
        setReply(m.id);
      },
    );
  if (t)
    toolRow(g, '从此消息创建分支', '复制至此处的历史', () => nameDialog(t, 'fork', m.id));
  if (
    !m.withdrawn &&
    !m.inherited &&
    ['chat', 'file'].includes(m.kind || 'chat') &&
    m.author === state.me.name
  )
    toolRow(g, '撤回这条消息', '仅限自己的原消息', () => confirmWithdraw(m));
}
function confirmWithdraw(m) {
  const g = quickMenu(
    '撤回这条消息？',
    '已有分支中的同一条原文也会收起。由这条消息触发且仍在进行的任务会被取消。',
  );
  toolRow(
    g,
    '撤回消息',
    '确认',
    runMenu(async () => {
      await api('withdraw', { id: m.id });
      await refreshAfterWrite();
    }, '消息已撤回。'),
  );
  toolRow(g, '保留消息', '返回', () => $('modal').close());
}
function queueRead() {
  clearTimeout(readTimer);
  readTimer = setTimeout(markVisible, 180);
}
async function markVisible() {
  const t = state?.threads.find((t) => t.id === selected);
  if (
    !t ||
    (!t.unread && !t.mentioned) ||
    readBusy ||
    document.hidden ||
    !document.hasFocus() ||
    $('modal').open ||
    !$('shade').hidden ||
    $('workspace').hidden ||
    document.querySelector('dialog[open]')
  )
    return;
  const bounds = $('timeline').getBoundingClientRect();
  let at = 0;
  for (const r of $('messages').querySelectorAll('[data-mid]')) {
    const rect = r.getBoundingClientRect();
    if (
      Math.min(rect.bottom, bounds.bottom) - Math.max(rect.top, bounds.top) >=
      Math.min(20, rect.height)
    )
      at = Math.max(at, Number(r.dataset.mid) || 0);
  }
  if (at < 1 || at <= (readMarks.get(t.id) || 0)) return;
  readBusy = true;
  const who = identity;
  try {
    await api('thread-action', { thread: t.id, action: 'read', at });
    if (identity === who) {
      readMarks.set(t.id, at);
      await refreshAfterWrite();
    }
  } catch {
    /* 下次可见同步后重试 */
  } finally {
    readBusy = false;
  }
}
$('timeline').addEventListener('scroll', queueRead, { passive: true });
window.addEventListener('focus', queueRead);
window.addEventListener('resize', queueRead);
window.addEventListener('pagehide', () => persistDraft());

function size(n) {
  if (!Number.isFinite(n)) return '';
  return n < 1024
    ? n + ' B'
    : n < 1048576
      ? (n / 1024).toFixed(1) + ' KB'
      : (n / 1048576).toFixed(1) + ' MB';
}
const statuses = {
  approval: '待审批',
  pending: '待处理',
  queued: '排队中',
  running: '执行中',
  partial: '部分完成',
  completed: '已完成',
  done: '已完成',
  succeeded: '已完成',
  success: '已完成',
  failed: '失败',
  interrupted: '已中断',
  cancelled: '已取消',
  canceled: '已取消',
  expired: '已过期',
  waiting: '等待中',
};
function taskRow(t) {
  const r = node('div', 'task'),
    tag = node('span', '', statuses[t.status] || t.status);
  tag.dataset.state = ['running', 'approval'].includes(t.status)
    ? 'active'
    : ['done', 'completed', 'succeeded', 'success'].includes(t.status)
      ? 'success'
      : ['failed', 'expired'].includes(t.status)
        ? 'bad'
        : '';
  r.append(node('strong', '', '@' + t.agent), tag);
  if (t.owner) r.append(node('small', '', t.owner + ' 发起'));
  if (t.parent) r.append(node('small', '', '交接任务'));
  if (t.status === 'approval' && t.instruction)
    r.append(node('p', 'task-request', t.instruction));
  const opts = t.options || {},
    facts = [];
  if (t.pdfChars) facts.push(['PDF 摘录', t.pdfChars.toLocaleString() + ' 字符']);
  if (t.pdfEmpty) facts.push(['PDF 提示', t.pdfEmpty + ' 份未取得正文']);
  if (t.pdfNative) facts.push(['PDF 原件', t.pdfNative + ' 份']);
  if (t.repoDocs) facts.push(['仓库资料', '已准备本讨论仓库资料']);
  if (opts.model && opts.model !== 'default') facts.push(['模型', opts.model]);
  if (opts.effort && opts.effort !== 'default')
    facts.push(['思考程度', levels[opts.effort] || opts.effort]);
  if (opts.maxOutputTokens)
    facts.push(['输出上限', nf.format(opts.maxOutputTokens) + ' tokens']);
  if (opts.mode === 'plan') facts.push(['模式', '计划']);
  if (opts.approval === 'auto') facts.push(['审批', '自动审批']);
  if (Array.isArray(opts.plugins) && opts.plugins.length)
    facts.push(['插件', opts.plugins.join('、')]);
  if (facts.length) {
    const dl = node('dl', 'task-options');
    for (const [k, v] of facts) {
      dl.append(node('dt', '', k), node('dd', '', v));
    }
    r.append(dl);
  }
  if (t.status === 'approval' && state.me.role === 'owner')
    r.append(newButton('批准', 'minor', (e) => act(e.currentTarget, 'approve', t.id)));
  if (
    ['approval', 'pending', 'queued', 'running', 'waiting'].includes(t.status) &&
    (state.me.role === 'owner' || t.owner === state.me.name)
  )
    r.append(newButton('取消', 'minor', (e) => act(e.currentTarget, 'cancel', t.id)));
  return r;
}
async function act(btn, path, id) {
  btn.disabled = true;
  try {
    await api(path, { id });
    await refreshAfterWrite();
    notice(path === 'approve' ? '已批准任务' : '已取消任务');
  } catch (err) {
    notice(err.message, true);
    btn.disabled = false;
  }
}
function sendState() {
  $('send').disabled =
    waiting ||
    !selected ||
    (!$('draft').value.trim() && !window.roomFiles?.has(selected)) ||
    !!(target() && capPending && !cap);
}
$('draft').oninput = () => {
  persistDraft();
  updateTools();
  sendState();
};
$('draft').onkeydown = (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    if (!$('send').disabled) $('compose').requestSubmit();
  }
};
$('compose').onsubmit = async (e) => {
  e.preventDefault();
  const tid = selected,
    raw = $('draft').value,
    txt = raw.trim();
  if (waiting || !tid || (!txt && !window.roomFiles?.has(tid))) return;
  if (target() && capPending && !cap) return;
  const ref = replyTo,
    who = identity,
    key = toolKey,
    opts = target() && cap ? options() : undefined,
    fingerprint = JSON.stringify([txt, opts, ref, window.roomFiles?.selectionKey(tid)]);
  let old = nonces.get(tid);
  if (old?.text !== fingerprint) {
    old = {
      text: fingerprint,
      nonce:
        typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
              b.toString(16).padStart(2, '0'),
            ).join(''),
    };
    nonces.set(tid, old);
  }
  waiting = true;
  sendState();
  closeMentions();
  try {
    const payload = {
      thread: tid,
      text: txt,
      nonce: old.nonce,
      ...(ref != null ? { replyTo: ref } : {}),
      ...(opts ? { options: opts } : {}),
    };
    if (window.roomFiles?.has(tid)) {
      if (txt) await window.roomFiles.sendBundle(tid, payload);
      else await window.roomFiles.send(tid, { replyTo: ref });
    } else if (txt) await api('messages', payload);
    if (who !== identity) return;
    nonces.delete(tid);
    if (old.failed) notice('已发送。');
    if (
      selected === tid &&
      replyTo === ref &&
      $('draft').value === raw &&
      JSON.stringify(opts) === JSON.stringify(target() && cap ? options() : undefined)
    ) {
      $('draft').value = '';
      replyTo = null;
      persistDraft(tid);
      paintReply();
      settings.delete(key);
      updateTools();
    } else if (selected !== tid && drafts.get(tid) === raw && replies.get(tid) === ref) {
      drafts.delete(tid);
      replies.delete(tid);
      ss.set(sk('draft', tid), null);
      settings.delete(key);
    }
    await refreshAfterWrite();
    if (selected === tid) $('timeline').scrollTop = $('timeline').scrollHeight;
  } catch (err) {
    old.failed = true;
    notice(err.message, true);
  } finally {
    waiting = false;
    sendState();
  }
};
function closeMentions() {
  $('mention-menu').hidden = true;
  $('mention').setAttribute('aria-expanded', 'false');
}
$('mention').onclick = () => {
  const m = $('mention-menu');
  if (!m.hidden) {
    closeMentions();
    return;
  }
  const list = [
    ...(state?.members || []).map((x) => [x.name, false]),
    ...(state?.agents || []).map((x) => [x.name, true]),
  ];
  m.replaceChildren(
    ...(list.length
      ? list.map(([name, agent]) =>
          newButton('@' + name + ' · ' + (agent ? '智能体' : '成员'), '', () =>
            insertMention(name, agent),
          ),
        )
      : [empty('暂无可选成员与智能体。')]),
  );
  m.hidden = false;
  $('mention').setAttribute('aria-expanded', 'true');
};
document.addEventListener('click', (e) => {
  if (!e.target.closest('#mention,#mention-menu')) closeMentions();
});

let drawerTrigger = null;
function drawer(which) {
  const closing = !which && document.activeElement?.closest('#nav.open,#details.open');
  if (which) drawerTrigger = $(which === 'nav' ? 'open-nav' : 'open-details');
  for (const id of ['nav', 'details']) $(id).classList.toggle('open', id === which);
  $('shade').hidden = !which;
  if (which) $(which).querySelector('.drawer-close').focus();
  else {
    if (closing && drawerTrigger?.getClientRects().length)
      drawerTrigger.focus({ preventScroll: true });
    drawerTrigger = null;
  }
}
$('open-nav').onclick = () => drawer('nav');
$('open-details').onclick = () => drawer('details');
$('shade').onclick = () => drawer();
document.querySelectorAll('.drawer-close').forEach((e) => (e.onclick = () => drawer()));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const hasLayer = $('modal').open || !$('mention-menu').hidden || !$('shade').hidden;
    drawer();
    closeMentions();
    if (!hasLayer && replyTo != null) setReply(null);
  }
});
window.addEventListener('resize', () => {
  if (innerWidth > 1100 || (innerWidth > 650 && $('nav').classList.contains('open')))
    drawer();
});
function modal(title, kind = '') {
  drawer();
  toolPanel = kind;
  $('modal-title').textContent = title;
  const b = $('modal-body');
  b.replaceChildren();
  if (!$('modal').open) $('modal').showModal();
  return b;
}
$('modal').addEventListener('close', () => {
  if (!$('modal').open) {
    toolPanel = '';
    $('modal-body').replaceChildren();
  }
});
function field(form, labelText, input) {
  const l = node('label', '', labelText);
  l.htmlFor = input.id;
  form.append(l, input);
}
function formModal(title) {
  const body = modal(title),
    form = node('form', 'modal-form'),
    err = node('div', 'form-error');
  err.setAttribute('role', 'alert');
  body.append(form);
  return { body, form, err };
}
$('new-thread').onclick = () => {
  const { form, err } = formModal('新建对话'),
    input = node('input'),
    btn = node('button', 'primary', '创建对话');
  input.id = 'thread-name';
  input.required = true;
  input.placeholder = '例如：界面设计讨论';
  field(form, '对话名称', input);
  form.append(err, btn);
  input.focus();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const title = input.value.trim();
    if (!title) {
      input.focus();
      return;
    }
    btn.disabled = true;
    try {
      const t = await api('threads', { title });
      await refreshAfterWrite();
      if (state) select(t.id);
      if (form.isConnected) $('modal').close();
    } catch (ex) {
      err.textContent = ex.message;
      btn.disabled = false;
    }
  };
};
$('invite').onclick = () => {
  if (state?.me.role !== 'owner') return;
  const { body, form, err } = formModal('邀请协作者'),
    name = node('input'),
    role = node('select'),
    btn = node('button', 'primary', '生成邀请');
  name.id = 'invite-name';
  name.required = true;
  name.autocomplete = 'off';
  name.placeholder = '为协作者设置唯一名称';
  role.id = 'invite-role';
  for (const [id, label] of [
    ['member', '项目成员'],
    ['worker', '远程智能体'],
  ]) {
    const opt = node('option', '', label);
    opt.value = id;
    role.append(opt);
  }
  field(form, '协作者名称', name);
  field(form, '身份', role);
  const memberBox = node('div', 'modal-form membership'),
    member = node('select');
  member.id = 'worker-member';
  memberBox.hidden = true;
  for (const m of state.members || []) {
    const o = node('option', '', m.name);
    o.value = m.name;
    member.append(o);
  }
  member.value = state.me.name;
  field(memberBox, '远程智能体所属成员', member);
  role.onchange = () => {
    memberBox.hidden = role.value !== 'worker' || !member.options.length;
  };
  form.append(memberBox, err, btn);
  name.focus();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const val = name.value.trim(),
      type = role.value;
    if (!val) {
      name.focus();
      return;
    }
    btn.disabled = true;
    try {
      const data = await api('invite', {
        name: val,
        role: type,
        ...(type === 'worker' && member.value ? { member: member.value } : {}),
      });
      if (!form.isConnected) return;
      let url = new URL(location.origin);
      if (data.baseUrl) {
        try {
          const candidate = new URL(data.baseUrl);
          if (
            ['https:', 'http:'].includes(candidate.protocol) &&
            !candidate.username &&
            !candidate.password
          )
            url = candidate;
        } catch {
          /* 使用当前来源 */
        }
      }
      url.hash = new URLSearchParams({ token: data.token }).toString();
      const value = type === 'worker' ? data.token : url.href,
        box = node('div', 'modal-form'),
        out = node('textarea', 'result'),
        copy = newButton('复制', 'primary', async () => {
          try {
            await navigator.clipboard.writeText(value);
            notice('已复制');
          } catch {
            out.focus();
            out.select();
            notice('内容已选中，请手动复制。');
          }
        });
      out.value = value;
      out.readOnly = true;
      out.id = 'invite-result';
      field(box, type === 'worker' ? '远程智能体令牌' : '成员邀请链接', out);
      box.append(
        node('p', 'help', '请私下交给受邀者，任何持有此凭据的人都可使用对应身份。'),
      );
      if (type === 'member') {
        const local = /^(?:localhost\.?|127(?:\.\d+){3}|\[::1\]|0\.0\.0\.0)$/i.test(
          url.hostname,
        );
        box.append(
          node(
            'p',
            'help',
            local
              ? '此邀请链接仅能在协作室主机打开。要邀请其他设备，请先配置可通过 Tailscale 访问的协作室地址，再生成邀请。'
              : '请让受邀者在可访问此地址的设备上打开链接。使用 Tailscale 时，请先连接获准访问协作室的专用网络。',
          ),
        );
      }
      box.append(copy);
      body.replaceChildren(box);
      out.focus();
      out.select();
    } catch (ex) {
      err.textContent = ex.message;
      btn.disabled = false;
    }
  };
};
const levels = {
  none: '无',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高',
  ultra: '超高',
};
const nf = new Intl.NumberFormat('zh-CN'),
  compact = new Intl.NumberFormat('en', {
    notation: 'compact',
    maximumFractionDigits: 1,
  });
function draftMention() {
  return (
    $('draft')
      .value.trimStart()
      .match(/^@([-_\p{L}\p{N}]+)(?=\s|$)/u)?.[1] || ''
  );
}
function target() {
  const n = draftMention().toLowerCase();
  return (n && state?.agents.find((a) => a.name.toLowerCase() === n)?.name) || '';
}
function targetKey() {
  return selected ? JSON.stringify([selected, target()]) : '';
}
function options() {
  const saved = settings.get(toolKey) || {},
    m = (cap?.models || []).find((x) => x.id === saved.model);
  const mode = cap?.modes?.includes(saved.mode)
    ? saved.mode
    : cap?.modes?.includes('execute')
      ? 'execute'
      : cap?.modes?.[0] || 'execute';
  const allowed = new Set((cap?.plugins || []).map((p) => p.id));
  return {
    model: m?.id || '',
    effort: m?.efforts?.includes(saved.effort) ? saved.effort : '',
    mode,
    approval:
      mode === 'execute' && cap?.canAuto && saved.approval === 'auto'
        ? 'auto'
        : 'default',
    plugins:
      mode === 'execute' ? (saved.plugins || []).filter((p) => allowed.has(p)) : [],
    ...(cap?.outputLimit === true && saved.maxOutputTokens
      ? { maxOutputTokens: saved.maxOutputTokens }
      : {}),
  };
}
function setOptions(change) {
  if (!target() || !cap) return;
  settings.set(toolKey, { ...options(), ...change });
  paintTools();
}
function fillSelect(el, list, value, placeholder) {
  const rows = [['', placeholder], ...list],
    key = JSON.stringify(rows);
  if (el.dataset.key !== key) {
    el.replaceChildren(
      ...rows.map(([v, label]) => {
        const o = node('option', '', label);
        o.value = v;
        return o;
      }),
    );
    el.dataset.key = key;
  }
  el.value = value;
  el.disabled = !list.length;
}
function updateTools(force = false) {
  const key = targetKey();
  if (!state || !key) return;
  if (key !== toolKey) {
    toolKey = key;
    capSeq++;
    cap = null;
    capError = '';
    capTime = 0;
    capPending = null;
  }
  if (!capPending && (force || !capTime || Date.now() - capTime > 45000)) {
    const seq = ++capSeq,
      query = new URLSearchParams({ agent: target() || 'codex', thread: selected });
    if (target() && settings.get(key)?.model) query.set('model', settings.get(key).model);
    capTime = Date.now();
    capPending = (async () => {
      try {
        const c = await api('tools?' + query);
        if (seq !== capSeq) return;
        if (
          !Array.isArray(c.models) ||
          !Array.isArray(c.plugins) ||
          !Array.isArray(c.modes)
        )
          throw Error('服务未提供工具能力');
        cap = c;
        capError = '';
      } catch (e) {
        if (seq !== capSeq) return;
        cap = null;
        capError = e.message;
      } finally {
        if (seq === capSeq) {
          capPending = null;
          paintTools();
          sendState();
          if ($('modal').open && toolPanel === 'tools') openTools();
          if ($('modal').open && toolPanel === 'metrics') openMetrics(false);
        }
      }
    })();
  }
  paintTools();
  sendState();
}
function metricSummary(m, kind) {
  if (!m) return '—';
  if (m.status === 'restricted') return '受限';
  if (kind === 'context') {
    return Number.isFinite(m.percent)
      ? (m.source === 'estimated' ? '约' : '') + m.percent + '%'
      : Number.isFinite(m.tokens)
        ? (m.source === 'estimated' ? '约' : '') + compact.format(m.tokens)
        : '—';
  }
  const w = m.windows?.[0];
  if (kind === 'codex' && Number.isFinite(w?.remainingPercent))
    return '余 ' + w.remainingPercent + '%';
  if (
    kind === 'agy' &&
    Number.isFinite(w?.remainingMin) &&
    Number.isFinite(w?.remainingMax)
  )
    return (
      '余 ' +
      (w.remainingMin === w.remainingMax
        ? w.remainingMin
        : w.remainingMin + '–' + w.remainingMax) +
      '%'
    );
  return kind === 'agy' && Number.isFinite(m.requests)
    ? compact.format(m.requests) + ' 次'
    : '—';
}
const draftEncoder = new TextEncoder(),
  draftPercent = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
function draftUsage(context) {
  const text = $('draft').value,
    bytes = draftEncoder.encode(text).length,
    contribution = Math.ceil((bytes * 2) / 3);
  const base =
    Number.isFinite(context?.draftBaseTokens) && context.draftBaseTokens >= 0
      ? context.draftBaseTokens
      : null;
  const limit =
    Number.isFinite(context?.draftWindow) && context.draftWindow > 0
      ? context.draftWindow
      : null;
  const total = base !== null ? base + contribution : null,
    ratio = limit && total !== null ? (total * 100) / limit : null;
  const pct =
    ratio === null
      ? ''
      : ratio > 0 && ratio < 0.1
        ? '<0.1%'
        : draftPercent.format(ratio) + '%';
  return { base, contribution, limit, total, pct, ratio };
}
function draftLine(g) {
  if (g.total === null)
    return '草稿文本约 ' + nf.format(g.contribution) + ' tokens · 历史与附件待估';
  return (
    '草稿上下文约 ' +
    nf.format(g.total) +
    ' tokens · ' +
    (g.pct ? '占窗口 ' + g.pct : '窗口未知')
  );
}
function paintTools() {
  const a = target(),
    o = options(),
    models = cap?.models || [],
    m = models.find((x) => x.id === o.model),
    metrics = cap?.metrics;
  $('compose-target').textContent = a
    ? '派给 @' + a
    : (state?.members || []).some(
          (m) => m.name.toLowerCase() === draftMention().toLowerCase(),
        )
      ? '提醒 @' + draftMention()
      : draftMention()
        ? '未注册的成员或智能体'
        : '群聊消息';
  $('model-tools').hidden = !a;
  fillSelect(
    $('model-select'),
    models.map((m) => [m.id, m.label || m.id]),
    o.model,
    '执行器默认',
  );
  fillSelect(
    $('effort-select'),
    (m?.efforts || []).map((v) => [v, levels[v] || v]),
    o.effort,
    '默认',
  );
  $('cap-note').textContent = !a
    ? ''
    : capError
      ? '配置不可用，可按默认设置派工。'
      : !cap
        ? '正在读取能力…'
        : !models.length
          ? '执行器未提供模型配置。'
          : !o.model
            ? '选择模型可查看支持的思考程度。'
            : !m?.efforts?.length
              ? '该模型未提供思考程度选项。'
              : '';
  $('cap-note').hidden = !$('cap-note').textContent;
  const hasOutputLimit = !!a && cap?.outputLimit === true,
    slider = $('output-limit-slider');
  $('output-limit').hidden = !hasOutputLimit;
  $('output-limit-unsupported').hidden = !a || !cap || hasOutputLimit;
  slider.value = o.maxOutputTokens || 0;
  const limitLabel = o.maxOutputTokens
    ? nf.format(o.maxOutputTokens) + ' tokens'
    : '自动';
  slider.setAttribute('aria-valuetext', limitLabel);
  $('output-limit-value').textContent = limitLabel;
  $('output-limit-reset').disabled = !o.maxOutputTokens;
  $('active-options').textContent = a
    ? [
        o.mode === 'plan' ? '计划模式' : '',
        o.approval === 'auto' ? '自动审批' : '',
        o.plugins.length ? o.plugins.length + ' 个插件' : '',
      ]
        .filter(Boolean)
        .join(' · ')
    : '';
  $('metrics-strip').textContent =
    'Codex ' +
    metricSummary(metrics?.codex, 'codex') +
    '　AGY ' +
    metricSummary(metrics?.agy, 'agy') +
    '　' +
    (metrics?.context?.source === 'estimated' ? '上下文估算 ' : '最近上下文 ') +
    metricSummary(metrics?.context, 'context');
  const g = draftUsage(metrics?.context);
  $('draft-budget').textContent = draftLine(g);
  $('draft-budget').dataset.over = String(g.ratio !== null && g.ratio >= 100);
  $('draft-budget').title =
    (a ? '当前任务' : '按默认 Codex 试算，普通群聊不会调用模型') +
    '。点击查看草稿文本、历史及附件的估算明细。';
  $('metrics-strip').title = [
    '查看全部额度与上下文',
    metrics?.codex?.windows?.[0]?.label
      ? 'Codex 显示窗口：' + metrics.codex.windows[0].label
      : '',
    metrics?.agy?.windows?.[0]?.label
      ? 'AGY 显示分组：' + metrics.agy.windows[0].label + '（各可用账户的剩余范围）'
      : '',
  ]
    .filter(Boolean)
    .join('\n');
  $('tools-open').disabled = !selected;
}
$('model-select').onchange = (e) => {
  setOptions({ model: e.target.value, effort: '' });
  capPending = null;
  if (cap?.metrics) cap = { ...cap, metrics: { ...cap.metrics, context: null } };
  updateTools(true);
};
$('effort-select').onchange = (e) => setOptions({ effort: e.target.value });
$('output-limit-slider').oninput = (e) =>
  setOptions({ maxOutputTokens: Number(e.target.value) });
$('output-limit-reset').onclick = () => {
  setOptions({ maxOutputTokens: 0 });
  $('output-limit-slider').focus();
};
function toolRow(group, label, info, fn, disabled = false, pressed) {
  const b = newButton('', 'tool-row', fn);
  b.append(node('span', '', label), node('small', '', info));
  b.disabled = disabled;
  if (pressed !== undefined) b.setAttribute('aria-pressed', String(pressed));
  group.append(b);
  return b;
}
function openTools() {
  const body = modal('任务工具', 'tools'),
    wrap = node('div', 'tool-sheet'),
    group = node('div', 'tool-group'),
    more = node('div', 'tool-group'),
    a = target(),
    o = options();
  body.append(wrap);
  wrap.append(
    node(
      'p',
      'tool-caption',
      a
        ? '本次任务将交给 @' + a + '。设置只应用于当前对话的这份任务草稿。'
        : '在消息开头选择 @智能体 后，可设置模型、计划模式和审批。',
    ),
    group,
    more,
  );
  const plan = !!a && cap?.modes?.includes('plan'),
    execute = !!a && cap?.modes?.includes('execute');
  toolRow(
    group,
    '计划模式',
    plan ? (o.mode === 'plan' ? '已开启' : '关闭') : a ? '执行器未提供' : '先选择智能体',
    () => {
      setOptions({
        mode: o.mode === 'plan' ? 'execute' : 'plan',
        plugins: [],
        approval: 'default',
      });
      openTools();
    },
    !plan || !execute,
    o.mode === 'plan',
  );
  const pluginOk = !!a && o.mode === 'execute' && !!cap?.plugins?.length;
  toolRow(
    group,
    '选择插件',
    !a
      ? '先选择智能体'
      : o.mode === 'plan'
        ? '计划模式不可用'
        : !cap?.plugins?.length
          ? '执行器未提供'
          : o.plugins.length
            ? o.plugins.length + ' 个已选'
            : '未选择',
    openPlugins,
    !pluginOk,
  );
  const autoOk = !!a && o.mode === 'execute' && cap?.canAuto;
  toolRow(
    group,
    '自动审批',
    !a
      ? '先选择智能体'
      : o.mode === 'plan'
        ? '计划模式不可用'
        : !cap?.canAuto
          ? '不可用'
          : o.approval === 'auto'
            ? '本次已开启'
            : '关闭',
    () => {
      if (o.approval === 'auto') {
        setOptions({ approval: 'default' });
        openTools();
      } else confirmAuto();
    },
    !autoOk,
    o.approval === 'auto',
  );
  if (a === 'codex' && state.me.role !== 'owner')
    wrap.insertBefore(
      node('p', 'help', '成员发给主持人 Codex 的任务须经主持人批准。'),
      more,
    );
  toolRow(more, '添加附件', '发送时上传', () => {
    $('modal').close();
    $('upload').click();
  });
  toolRow(more, '用量与上下文', '查看详情', () => openMetrics());
  toolRow(
    more,
    'GitHub 仓库',
    cap?.repository
      ? '查看已连接仓库'
      : state.me.role === 'owner'
        ? '连接仓库'
        : '查看状态',
    openRepository,
  );
  if (capError)
    wrap.append(
      node('p', 'form-error', '无法读取工具配置：' + capError),
      newButton('重新读取', 'minor', () => {
        updateTools(true);
      }),
    );
  const guide = node('a', 'guide-link', '异机接入教程 ↗');
  guide.href = '/guide';
  guide.target = '_blank';
  guide.rel = 'noopener';
  wrap.append(guide);
}
$('tools-open').onclick = openTools;
function confirmAuto() {
  const b = modal('为这次任务开启自动审批？'),
    wrap = node('div', 'tool-sheet'),
    key = toolKey;
  wrap.append(
    node(
      'p',
      'help',
      '执行器可在服务允许的范围内继续处理操作，无需你逐项确认。此设置仅用于当前任务。',
    ),
    newButton('为本次任务开启', 'primary', () => {
      if (toolKey === key && cap?.canAuto) setOptions({ approval: 'auto' });
      openTools();
    }),
    newButton('保持默认审批', 'minor', openTools),
  );
  b.append(wrap);
}
function openPlugins() {
  const b = modal('选择任务插件'),
    wrap = node('div', 'tool-sheet');
  b.append(wrap);
  wrap.append(node('p', 'help', '只勾选这次执行需要的插件。'));
  for (const p of cap?.plugins || []) {
    const label = node('label', 'tool-choice'),
      cb = node('input');
    cb.type = 'checkbox';
    cb.checked = options().plugins.includes(p.id);
    cb.onchange = () => {
      const v = new Set(options().plugins);
      if (cb.checked && v.size >= 8) {
        cb.checked = false;
        notice('单次任务最多选择 8 个插件。', true);
        return;
      }
      if (cb.checked) v.add(p.id);
      else v.delete(p.id);
      setOptions({ plugins: [...v] });
    };
    label.append(node('span', '', p.label || p.id), cb);
    wrap.append(label);
  }
  wrap.append(newButton('完成', 'primary', openTools));
}
function openRepository() {
  const { form, err } = formModal('本对话的 GitHub 仓库'),
    repo = cap?.repository,
    tid = selected,
    key = toolKey;
  if (repo) {
    const item = node('div', 'repo-detail');
    item.append(
      node('strong', '', repo.url),
      node(
        'p',
        '',
        [repo.branch || '', (repo.commit || '').slice(0, 12)].filter(Boolean).join(' · '),
      ),
    );
    form.append(
      item,
      node('p', 'help', '本对话已连接此仓库。如需使用其他仓库，请新建对话。'),
    );
    return;
  } else
    form.append(node('p', 'help', cap ? '本对话尚未连接仓库。' : '仓库状态暂时不可用。'));
  if (state.me.role !== 'owner') {
    form.append(node('p', 'help', '只有工作区管理员可以连接仓库。'));
    return;
  }
  const inp = node('input'),
    btn = node('button', 'primary', '连接仓库');
  inp.id = 'repo-url';
  inp.type = 'url';
  inp.required = true;
  inp.placeholder = 'https://github.com/组织/仓库';
  field(form, 'GitHub 仓库地址', inp);
  form.append(
    node('p', 'help', '请填写仓库地址。不要粘贴访问令牌或带凭据的 URL。'),
    err,
    btn,
  );
  form.onsubmit = async (e) => {
    e.preventDefault();
    const url = inp.value.trim();
    try {
      const v = new URL(url);
      if (
        v.protocol !== 'https:' ||
        v.username ||
        v.password ||
        v.hostname !== 'github.com' ||
        v.port ||
        v.search ||
        v.hash ||
        !/^\/[\w.-]+\/[\w.-]+\/?$/.test(v.pathname)
      )
        throw Error();
    } catch {
      err.textContent = '请输入完整的 HTTPS GitHub 仓库地址。';
      return;
    }
    btn.disabled = true;
    err.textContent = '正在连接仓库…';
    try {
      await api('repository', { thread: tid, url });
      if (key === toolKey) {
        if (capPending) await capPending;
        updateTools(true);
      }
      if (form.isConnected) $('modal').close();
      notice('已连接仓库。');
    } catch (ex) {
      err.textContent = ex.message;
      btn.disabled = false;
    }
  };
}
function metricText(card, msg) {
  card.append(node('p', '', msg));
}
function clockTime(value) {
  if (!value) return '';
  const d = new Date(value);
  return isNaN(d.valueOf())
    ? ''
    : d.toLocaleString('zh-CN', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
}
function nText(n, unit = '') {
  return Number.isFinite(n) ? nf.format(n) + unit : '未提供';
}
function openMetrics(refresh = true) {
  const b = modal('用量与上下文', 'metrics'),
    wrap = node('div', 'tool-sheet'),
    m = cap?.metrics;
  b.append(wrap);
  function card(title) {
    const c = node('section', 'metric-card');
    c.append(node('h3', '', title));
    wrap.append(c);
    return c;
  }
  for (const [name, title] of [
    ['codex', 'Codex 配额'],
    ['agy', 'AGY 用量'],
  ]) {
    const c = card(title),
      v = m?.[name];
    if (v?.status === 'restricted') {
      metricText(c, '仅工作区管理员可查看。');
      continue;
    }
    if (!v || v.status === 'unavailable') {
      metricText(c, '暂时无法读取。');
      continue;
    }
    for (const w of v.windows || []) {
      const range =
        name === 'codex'
          ? '剩余 ' + nText(w.remainingPercent, '%')
          : '各可用账户剩余 ' +
            nText(w.remainingMin, '%') +
            ' 至 ' +
            nText(w.remainingMax, '%');
      metricText(
        c,
        [w.label || '配额窗口', range, w.resetAt ? '重置于 ' + clockTime(w.resetAt) : '']
          .filter(Boolean)
          .join(' · '),
      );
    }
    if (name === 'agy')
      metricText(
        c,
        '最近 7 天请求 ' +
          nText(v.requests, ' 次') +
          '，共 ' +
          nText(v.totalTokens, ' tokens') +
          '。',
      );
    if (name === 'agy' && v.quotaAsOf)
      metricText(c, '额度采样于 ' + clockTime(v.quotaAsOf));
    if (name === 'codex' && !v.windows?.length) metricText(c, '未提供配额窗口。');
    if (v.asOf) metricText(c, '更新于 ' + clockTime(v.asOf));
  }
  const x = m?.context,
    g = draftUsage(x),
    draftCard = card('当前草稿预估');
  metricText(draftCard, draftLine(g) + '。');
  metricText(
    draftCard,
    (g.base === null
      ? '历史与附件的估算暂不可用。'
      : '历史与附件约 ' + nText(g.base, ' tokens') + '。') +
      '草稿文本在历史与任务指令中各出现一次，按 UTF-8 字节数除以 3 估算，两处合计约 ' +
      nText(g.contribution, ' tokens') +
      '。',
  );
  metricText(
    draftCard,
    g.limit === null
      ? '所选模型未提供窗口大小。'
      : '所选模型窗口为 ' + nText(g.limit, ' tokens') + '。',
  );
  if (!target())
    metricText(draftCard, '未选择智能体时按 Codex 试算。普通群聊消息不会发起模型请求。');
  if (g.ratio !== null && g.ratio >= 100)
    metricText(draftCard, '估算已达到模型窗口，可缩短草稿或新建对话。');
  const c = card(x?.source === 'estimated' ? '服务端上下文估算' : '最近请求的上下文');
  if (!x || x.source === 'unknown') metricText(c, '尚无可用的上下文记录。');
  else {
    metricText(
      c,
      [
        x.agent ? '@' + x.agent : '',
        x.model || '',
        x.source === 'estimated' ? '无实测报告' : '执行器报告',
      ]
        .filter(Boolean)
        .join(' · '),
    );
    metricText(
      c,
      (x.source === 'estimated' ? '服务端估算 ' : '最近请求使用 ') +
        nText(x.tokens, ' tokens') +
        '，窗口 ' +
        nText(x.window, ' tokens') +
        '，占用 ' +
        nText(x.percent, '%') +
        '。',
    );
  }
  const usageCard = card('最近任务累计用量');
  if (x && [x.inputTokens, x.outputTokens, x.cachedTokens].some(Number.isFinite))
    metricText(
      usageCard,
      '输入 ' +
        nText(x.inputTokens) +
        '，输出 ' +
        nText(x.outputTokens) +
        '，缓存输入 ' +
        nText(x.cachedTokens) +
        ' tokens。',
    );
  else metricText(usageCard, '尚未提供累计用量。');
  if (capError) wrap.append(node('p', 'form-error', capError));
  wrap.append(
    newButton(capPending ? '读取中…' : '刷新用量', 'minor', () => updateTools(true)),
  );
  if (refresh) updateTools(true);
}
$('metrics-strip').onclick = () => openMetrics();
$('draft-budget').onclick = () => openMetrics();
async function start() {
  if (entryToken) {
    const t = entryToken;
    entryToken = null;
    await login(t);
  } else await sync();
  timer = setInterval(() => {
    if (state && !document.hidden) sync();
  }, 2000);
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state) sync();
});
window.roomFiles?.init({
  getThread: () => selected,
  onChange: sendState,
  notice: (msg, err) => notice(msg, err),
  deleteFile: async (id) => {
    await api('files/delete', { id });
    await refreshAfterWrite();
  },
});
start();
