import test from 'node:test';
import assert from 'node:assert/strict';
import * as registry from '../src/runtime/agent-runtime.mjs';

test('the portable registry exposes existing and new built-in agent defaults', () => {
  assert.deepEqual(registry.routerAgents, [
    'neon',
    'hydrogen',
    'carbon',
    'opus',
    'sonnet',
  ]);
  assert.deepEqual(registry.builtinAgents, [...registry.routerAgents, 'codex']);
  for (const [agent, model] of [
    ['neon', 'gemini-4-neon'],
    ['hydrogen', 'gemini-4-hydrogen'],
    ['carbon', 'gemini-4-carbon'],
    ['opus', 'claude-opus-5-5'],
    ['sonnet', 'claude-sonnet-5-5'],
    ['codex', ''],
  ]) {
    assert.equal(registry.defaultModelFor(agent), model);
    assert.equal(registry.profileFor(agent).model, model);
  }
  assert.equal(registry.defaultModelFor('constructor'), undefined);
  assert.equal(registry.routerAgentForModel('claude-opus-5-5'), 'opus');
  assert.equal(registry.routerAgentForModel('claude-sonnet-5-5-medium'), 'sonnet');
  assert.equal(registry.routerAgentForModel('gemini-4-hydrogen-xhigh'), 'hydrogen');
  assert.equal(registry.routerAgentForModel('claude-opus-5-5-xhigh'), undefined);
  assert.equal(registry.routerAgentForModel('gemini-4-carbon-pro'), undefined);
  assert.equal(registry.routerAgentForModel('claude-sonnet-5-50'), undefined);
  assert.equal(
    registry.profileFor('friend', { remote: true, model: 'custom' }).model,
    'custom',
  );
});

for (const suffix of ['', '/v1/']) {
  test(
    'router catalogue uses the configured prefix and advertised model IDs ' + suffix,
    async (t) => {
      const previous = [
        process.env.LOCAL_ROUTER_BASE_URL,
        process.env.LOCAL_ROUTER_API_KEY,
      ];
      process.env.LOCAL_ROUTER_BASE_URL = 'http://127.0.0.1:8045/router' + suffix;
      process.env.LOCAL_ROUTER_API_KEY = 'fixture-key';
      t.after(() => {
        for (const [index, key] of [
          'LOCAL_ROUTER_BASE_URL',
          'LOCAL_ROUTER_API_KEY',
        ].entries()) {
          if (previous[index] === undefined) delete process.env[key];
          else process.env[key] = previous[index];
        }
      });
      const ids = [
        'gemini-4-neon',
        'gemini-4-neon-medium',
        'gemini-4-hydrogen',
        'gemini-4-hydrogen-xhigh',
        'gemini-4-carbon-low',
        'claude-opus-5-5',
        'claude-opus-5-5-low',
        'claude-opus-5-5-high',
        'claude-opus-5-5-xhigh',
        'claude-sonnet-5-5',
        'claude-sonnet-5-5-medium',
        'claude-sonnet-5-50',
        'claude-sonnet-5-5-extra-high',
        'unrelated-model',
        'unrelated-model-high',
      ];
      let calls = 0;
      t.mock.method(globalThis, 'fetch', async (url, opts) => {
        calls++;
        assert.equal(url, 'http://127.0.0.1:8045/router/v1/models');
        assert.equal(opts.headers.Authorization, 'Bearer fixture-key');
        assert.equal(opts.redirect, 'error');
        return Response.json({
          data: ids.map((id) => ({ id, context_window: 100_000 })),
        });
      });

      const { getCapabilities, routerModel, validateOptions } = await import(
        '../src/providers/capabilities.mjs?registry=' + encodeURIComponent(suffix)
      );
      const [opus, sonnet, hydrogen, carbon, foreign] = await Promise.all(
        ['opus', 'sonnet', 'hydrogen', 'carbon', 'friend'].map(getCapabilities),
      );
      assert.equal(calls, 1);
      assert.deepEqual(
        opus.models.map((m) => m.id),
        ['claude-opus-5-5'],
      );
      assert.deepEqual(opus.models[0].efforts, ['low', 'high']);
      assert.equal(opus.models[0].contextWindow, 100_000);
      assert.deepEqual(
        sonnet.models.map((m) => m.id),
        ['claude-sonnet-5-5'],
      );
      assert.deepEqual(sonnet.models[0].efforts, ['medium']);
      assert.deepEqual(
        hydrogen.models.map((m) => m.id),
        ['gemini-4-hydrogen', 'gemini-4-neon'],
      );
      assert.deepEqual(hydrogen.models[0].efforts, ['xhigh']);
      assert.deepEqual(carbon.models, []);
      assert.throws(() => validateOptions({ effort: 'low' }, carbon));
      assert.deepEqual(foreign.models, []);
      assert.equal(routerModel('opus'), 'claude-opus-5-5');
      assert.equal(routerModel('opus', 'low'), 'claude-opus-5-5-low');
      assert.equal(
        routerModel('claude-sonnet-5-5', 'medium'),
        'claude-sonnet-5-5-medium',
      );
      assert.equal(routerModel('claude-sonnet-5-5-medium'), 'claude-sonnet-5-5-medium');
      assert.equal(routerModel('hydrogen', 'xhigh'), 'gemini-4-hydrogen-xhigh');
      assert.throws(() => routerModel('opus', 'medium'), /路由未公布/);
      assert.throws(() => routerModel('opus', 'xhigh'), /路由未公布/);
      assert.throws(() => routerModel('claude-sonnet-5-50'), /路由未公布/);
      assert.throws(() => routerModel('unrelated-model', 'high'), /路由未公布/);
      assert.throws(() => routerModel('carbon'), /路由未公布/);
      assert.throws(() => routerModel('carbon', 'low'), /路由未公布/);
    },
  );
}
