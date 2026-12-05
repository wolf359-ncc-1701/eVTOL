import { routerAgents } from '../runtime/agent-runtime.mjs';
import { db, one, run } from './store.mjs';
import { connectingRepo } from './repository.mjs';

db.exec(`CREATE TABLE IF NOT EXISTS task_access (
  task TEXT PRIMARY KEY, access TEXT NOT NULL CHECK(access IN ('shared','exclusive'))
)`);

// A scoped provider can only publish new immutable attachments. Only the native
// host executor can change shared project files. Unnegotiated workers are exclusive.
function accessFor(task) {
  if (task.agent === 'codex') {
    const options = one('SELECT options FROM task_settings WHERE task=?', task.id);
    const writing =
      process.env.COLLAB_NATIVE_CODEX === '1' &&
      JSON.parse(options?.options || '{}').mode !== 'plan';
    return writing ? 'exclusive' : 'shared';
  }
  if (routerAgents.includes(task.agent)) return 'shared';
  const caps = one(
    'SELECT capabilities FROM worker_capabilities WHERE name=?',
    task.agent,
  );
  return JSON.parse(caps?.capabilities || '{}').adapter ? 'shared' : 'exclusive';
}

export function claimNext(agent) {
  if (!one("SELECT 1 FROM tasks WHERE status='queued' AND agent=? LIMIT 1", agent))
    return null;
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (error) {
    // A concurrent claim or database backup can hold the write lock until the next pump.
    if (error.errcode === 5 || error.errcode === 6) return null;
    throw error;
  }
  try {
    const active = db
      .prepare(
        `SELECT t.agent,t.thread,COALESCE(a.access,'exclusive') AS access
      FROM tasks t LEFT JOIN task_access a ON a.task=t.id WHERE t.status='running'`,
      )
      .all();
    const queued = db
      .prepare("SELECT * FROM tasks WHERE status='queued' ORDER BY rowid")
      .all();
    const earlierWriters = new Set();
    if (active.length < 8 && !active.some((task) => task.agent === agent)) {
      for (const task of queued) {
        const access = accessFor(task);
        const blocked = active.some(
          (other) =>
            other.thread === task.thread &&
            (access === 'exclusive' || other.access === 'exclusive'),
        );
        if (
          task.agent === agent &&
          !blocked &&
          !earlierWriters.has(task.thread) &&
          !connectingRepo(task.thread)
        ) {
          run(
            "UPDATE tasks SET status='running',heartbeat=? WHERE id=? AND status='queued'",
            Date.now(),
            task.id,
          );
          run('INSERT OR REPLACE INTO task_access VALUES(?,?)', task.id, access);
          db.exec('COMMIT');
          return task;
        }
        // Unconnected workers cannot reserve a discussion indefinitely.
        if (task.agent === 'codex' && access === 'exclusive')
          earlierWriters.add(task.thread);
      }
    }
    db.exec('COMMIT');
    return null;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
