import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  publishTaskSnapshot,
  publishTaskTerminal,
  subscribeTaskEvents,
} from '../src/server/task-events.mjs';

test('each subscriber receives only its task and replay keeps the latest cumulative snapshot', async () => {
  const first = { id: 'first' },
    second = { id: 'second' };
  publishTaskSnapshot(first, { text: 'A', summary: '', revision: 0 });
  publishTaskSnapshot(second, { text: 'Unrelated', summary: '', revision: 0 });
  publishTaskSnapshot(first, { text: 'AB', summary: 'brief', revision: 0 });
  const watch = subscribeTaskEvents(first.id);
  try {
    const initial = await watch.next();
    assert.equal(initial.value.text, 'AB');
    publishTaskSnapshot(first, { text: '', summary: '', revision: 1 });
    const reset = await watch.next();
    assert.equal(reset.value.revision, 1);
    assert.ok(reset.value.seq > initial.value.seq);
    publishTaskSnapshot(first, { text: 'stale', summary: '', revision: 0 });
    publishTaskSnapshot(first, { text: 'new', summary: '', revision: 1 });
    const next = await watch.next();
    assert.equal(next.value.text, 'new');
    assert.ok(next.value.seq > reset.value.seq);
    publishTaskTerminal(first);
    assert.equal((await watch.next()).value.type, 'terminal');
    assert.equal((await watch.next()).done, true);
  } finally {
    watch.close();
  }
});

test('bounded pending publication coalesces slow consumer snapshots and terminal is delivered last', async () => {
  const task = { id: 'many' };
  const watch = subscribeTaskEvents(task.id);
  try {
    for (let i = 0; i < 500; i++)
      publishTaskSnapshot(task, { text: 'row ' + i, revision: 0 });
    publishTaskTerminal(task);
    publishTaskSnapshot(task, { text: 'after terminal', revision: 1 });
    assert.equal((await watch.next()).value.text, 'row 499');
    assert.equal((await watch.next()).value.type, 'terminal');
    assert.equal((await watch.next()).done, true);
  } finally {
    watch.close();
  }
});

test('closing or aborting settles an idle waiter without affecting other subscribers', async () => {
  const task = { id: 'idle' },
    controller = new AbortController();
  const a = subscribeTaskEvents(task.id, controller.signal),
    b = subscribeTaskEvents(task.id);
  const pending = a.next();
  controller.abort();
  assert.equal((await pending).done, true);
  publishTaskSnapshot(task, { text: 'visible', revision: 0 });
  assert.equal((await b.next()).value.text, 'visible');
  const next = b.next();
  b.close();
  assert.equal((await next).done, true);
});

test('replay sanitizes bounded public fields and excludes untrusted metadata', async () => {
  const task = { id: 'privacy' };
  const watch = subscribeTaskEvents(task.id);
  publishTaskSnapshot(task, {
    text: '<think>private</think>public',
    summary: 'brief',
    revision: 0,
    secret: 'never',
  });
  const { value } = await watch.next();
  assert.equal(value.text, 'public');
  assert.equal(value.summary, 'brief');
  assert.equal(value.secret, undefined);
  watch.close();
});
