import { buildOpenVspModel, normalizeOpenVspRequest } from './openvsp.mjs';
import { activity } from './activity.mjs';
import {
  renderExplicitArtifact,
  validateArtifact,
} from '../runtime/artifact-factory.mjs';
import { discardPublishedFile, upload } from './attachments.mjs';
import { db, hash, one, run } from './store.mjs';

const maximumTaskArtifacts = 8;
const outputLimit = 2 * 1024 * 1024;

db.exec(`
  CREATE TABLE IF NOT EXISTS task_artifact_receipts (
    task TEXT NOT NULL,
    call_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    file TEXT NOT NULL,
    PRIMARY KEY(task,call_id)
  )
`);

function previousTaskArtifact(taskId, callId, fingerprint) {
  const prior = one(
    `
    SELECT receipt.fingerprint,receipt.file,files.name
    FROM task_artifact_receipts receipt LEFT JOIN files ON files.id=receipt.file
    WHERE receipt.task=? AND receipt.call_id=?
  `,
    taskId,
    callId,
  );
  if (!prior) return null;
  if (prior.fingerprint !== fingerprint) {
    throw Object.assign(Error('同一工具调用编号已用于其他文件。'), { status: 409 });
  }
  if (prior.name == null) {
    throw Object.assign(Error('这份交付文件已删除或撤回。'), { status: 410 });
  }
  return { ok: true, fileId: prior.file, filename: prior.name };
}

function currentArtifactTask(id) {
  const current = one(
    `
    SELECT t.*,s.options FROM tasks t LEFT JOIN task_settings s ON s.task=t.id
    WHERE t.id=?
  `,
    id,
  );
  if (!current || current.status !== 'running' || !Number.isSafeInteger(current.source)) {
    throw Object.assign(Error('当前任务不可生成交付文件。'), { status: 409 });
  }
  const options = JSON.parse(current.options || '{}');
  if ((options.mode ?? 'execute') !== 'execute') {
    throw Object.assign(Error('计划模式无法生成交付文件。'), { status: 403 });
  }
  return current;
}

function publishTaskArtifact(taskId, callId, fingerprint, filename, bytes) {
  let stored;
  db.exec('SAVEPOINT create_task_artifact');
  try {
    const task = currentArtifactTask(taskId);
    const prior = previousTaskArtifact(task.id, callId, fingerprint);
    if (prior) {
      db.exec('RELEASE create_task_artifact');
      return { result: prior, created: false };
    }
    if (
      one('SELECT count(*) n FROM task_artifact_receipts WHERE task=?', task.id).n >=
      maximumTaskArtifacts
    ) {
      throw Object.assign(Error('本任务已达到交付文件数量上限。'), { status: 400 });
    }
    const file = upload(
      { name: task.agent },
      task.thread,
      filename,
      bytes,
      task.source,
      null,
    );
    stored = one('SELECT * FROM files WHERE id=?', file.id);
    run(
      'INSERT INTO task_artifact_receipts VALUES(?,?,?,?)',
      task.id,
      callId,
      fingerprint,
      file.id,
    );
    db.exec('RELEASE create_task_artifact');
    return {
      result: { ok: true, fileId: file.id, filename: stored.name },
      created: true,
    };
  } catch (error) {
    try {
      db.exec('ROLLBACK TO create_task_artifact; RELEASE create_task_artifact');
    } finally {
      if (stored) discardPublishedFile(stored);
    }
    if ([400, 403, 409, 410].includes(error.status)) throw error;
    throw Error('保存交付文件失败。');
  }
}

export function createTaskArtifact(task, input, callId) {
  if (
    typeof task?.id !== 'string' ||
    typeof callId !== 'string' ||
    !/^[-\w.:]{1,256}$/.test(callId)
  ) {
    throw Error('任务或工具调用编号无效。');
  }
  const current = currentArtifactTask(task.id);

  const emit = (entry) =>
    activity(current, { tool: 'artifact.create', callId, ...entry });
  let started = false;
  function start() {
    emit({ type: 'tool.start', label: '正在生成交付文件', outcome: 'running' });
    started = true;
  }
  let committed;
  try {
    const { filename, format, content } = validateArtifact(input);
    const fingerprint = hash(JSON.stringify([filename, format, content]));
    const prior = previousTaskArtifact(current.id, callId, fingerprint);
    if (prior) return prior;
    start();
    const bytes = renderExplicitArtifact(format, content);
    if (bytes.length > outputLimit) throw Error('交付文件超过大小上限。');
    committed = publishTaskArtifact(current.id, callId, fingerprint, filename, bytes);
  } catch (error) {
    if (!started) start();
    emit({ type: 'tool.end', label: '生成交付文件失败', outcome: 'error' });
    throw error;
  }
  const { result, created } = committed;
  if (created) {
    const { filename, fileId } = result;
    emit({
      type: 'file.write',
      label: '已写入 ' + filename,
      path: filename,
      outcome: 'ok',
    });
    emit({
      type: 'artifact',
      label: '已交付 ' + filename,
      path: filename,
      fileId,
      outcome: 'ok',
    });
  }
  emit({ type: 'tool.end', label: '已生成交付文件', outcome: 'ok' });
  return result;
}

export async function createOpenVspArtifact(task, callId, input, executable, signal) {
  if (!/^[-\w.:]{1,256}$/.test(callId)) throw Error('工具调用编号无效。');
  const current = currentArtifactTask(task.id);
  const request = normalizeOpenVspRequest(input);
  const fingerprint = hash(JSON.stringify(['openvsp', request]));
  const prior = previousTaskArtifact(current.id, callId, fingerprint);
  if (prior) return prior;
  const emit = (entry) => activity(current, { tool: 'openvsp.create', callId, ...entry });
  emit({ type: 'tool.start', label: 'OpenVSP 正在生成模型', outcome: 'running' });
  try {
    const bytes = await buildOpenVspModel(executable, request.components, signal);
    signal?.throwIfAborted();
    const { result, created } = publishTaskArtifact(
      current.id,
      callId,
      fingerprint,
      request.filename,
      bytes,
    );
    if (created) {
      const { filename, fileId } = result;
      emit({
        type: 'file.write',
        label: '已写入 ' + filename,
        path: filename,
        outcome: 'ok',
      });
      emit({
        type: 'artifact',
        label: '已交付 ' + filename,
        path: filename,
        fileId,
        outcome: 'ok',
      });
    }
    emit({ type: 'tool.end', label: 'OpenVSP 模型已生成', outcome: 'ok' });
    return result;
  } catch (error) {
    emit({ type: 'tool.end', label: 'OpenVSP 模型未生成', outcome: 'error' });
    throw error;
  }
}
