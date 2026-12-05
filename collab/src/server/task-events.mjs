import { publicAnswer } from '../providers/public-answer.mjs';

// Snapshots are cumulative. A single recent snapshot and the terminal signal
// suffice for replay and for subscribers whose socket temporarily stops accepting data.
const replay = new Map();
const listeners = new Map();
const maximumReplayTasks = 128;
let sequence = 0;

function publish(taskId, event) {
  const previous = replay.get(taskId);
  const packet = Object.freeze({ ...event, seq: ++sequence });
  const state =
    event.type === 'terminal' ? { ...previous, terminal: packet } : { snapshot: packet };
  replay.delete(taskId);
  replay.set(taskId, state);
  if (replay.size > maximumReplayTasks) replay.delete(replay.keys().next().value);
  for (const receive of listeners.get(taskId) || []) receive(packet);
}

export function publishTaskSnapshot(task, { text, summary, revision } = {}) {
  if (typeof task?.id !== 'string' || !Number.isSafeInteger(revision) || revision < 0)
    return;
  const state = replay.get(task.id);
  const previous = state?.snapshot;
  if (state?.terminal || (previous && previous.revision > revision)) return;
  const next = {
    type: 'snapshot',
    revision,
    text: publicAnswer(text, true).slice(0, 64000),
    summary: publicAnswer(summary, true).slice(0, 8000),
  };
  if (
    previous?.revision === revision &&
    previous.text === next.text &&
    previous.summary === next.summary
  )
    return;
  publish(task.id, next);
}

export function publishTaskTerminal(task) {
  if (typeof task?.id === 'string' && !replay.get(task.id)?.terminal) {
    publish(task.id, { type: 'terminal' });
  }
}

export function subscribeTaskEvents(taskId, signal) {
  const group = listeners.get(taskId) || new Set();
  let snapshot,
    terminal,
    waiter,
    closed = false;
  function close() {
    if (closed) return;
    closed = true;
    group.delete(receive);
    if (!group.size && listeners.get(taskId) === group) listeners.delete(taskId);
    signal?.removeEventListener('abort', close);
    snapshot = terminal = undefined;
    waiter?.({ done: true });
    waiter = undefined;
  }

  function take() {
    if (snapshot) {
      const value = snapshot;
      snapshot = undefined;
      return { value, done: false };
    }
    if (terminal) {
      const value = terminal;
      close();
      return { value, done: false };
    }
    return closed ? { done: true } : null;
  }

  function receive(event) {
    if (closed) return;
    if (event.type === 'snapshot') snapshot = event;
    else terminal = event;
    if (waiter) {
      const resolve = waiter;
      waiter = undefined;
      resolve(take());
    }
  }

  listeners.set(taskId, group);
  group.add(receive);
  const retained = replay.get(taskId);
  snapshot = retained?.snapshot;
  terminal = retained?.terminal;
  if (signal?.aborted) close();
  else signal?.addEventListener('abort', close, { once: true });
  return {
    close,
    next() {
      const current = take();
      if (current) return Promise.resolve(current);
      if (waiter) throw Error('Task subscription already has a pending read.');
      return new Promise((resolve) => {
        waiter = resolve;
      });
    },
  };
}
