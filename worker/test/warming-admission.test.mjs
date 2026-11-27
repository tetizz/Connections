import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import worker from '../src/index.js';

function fixture(t, overrides = {}) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async () => {
    calls.push('upstream');
    throw new Error('Unexpected provider work');
  });
  const env = {
    GAMES_CACHE: {
      async get() { calls.push('get'); return null; },
      async put() { calls.push('put'); },
      async list() { calls.push('list'); return {keys: [], list_complete: true}; },
    },
    ...overrides,
  };
  const pending = [];
  return {env, calls, pending, ctx: {waitUntil(promise) {pending.push(promise);}}};
}

test('a default scheduled invocation does no background or cache work', async t => {
  const f = fixture(t);
  await worker.scheduled({}, f.env, f.ctx);
  await Promise.all(f.pending);
  assert.deepEqual(f.calls, []);
  assert.equal(f.pending.length, 0);
});

test('anonymous warm requests do no work even when warming is explicitly enabled', async t => {
  const f = fixture(t, {CACHE_WARMING_ENABLED: 'true', OWNER_CODE: 'fixture-owner'});
  for (const method of ['GET', 'POST']) {
    const result = await worker.fetch(new Request('https://worker.test/search/warm', {method}), f.env, f.ctx);
    assert.equal(result.status, 401);
  }
  assert.deepEqual(f.calls, []);
  assert.equal(f.pending.length, 0);
});

test('owner credentials cannot enable disabled warming', async t => {
  const f = fixture(t, {OWNER_CODE: 'fixture-owner'});
  const request = new Request('https://worker.test/search/warm?force=1', {
    method: 'POST', headers: {'X-Owner-Code': 'fixture-owner'}
  });
  const result = await worker.fetch(request, f.env, f.ctx);
  assert.equal(result.status, 403);
  assert.deepEqual(f.calls, []);
  assert.equal(f.pending.length, 0);
});

test('disabled warming preserves read-only status and graph inspection', async t => {
  const f = fixture(t);
  for (const query of ['status=1', 'graph=1']) {
    const result = await worker.fetch(new Request(`https://worker.test/search/warm?${query}`), f.env, f.ctx);
    assert.equal(result.status, 200);
  }
  assert.ok(f.calls.every(call => call === 'get'));
  assert.equal(f.pending.length, 0);
});

test('enabled owner requests retain normal warm status handling', async t => {
  const f = fixture(t, {CACHE_WARMING_ENABLED: true, OWNER_CODE: 'fixture-owner'});
  const health = await worker.fetch(new Request('https://worker.test/health'), f.env);
  const {release} = await health.json();
  f.env.GAMES_CACHE.get = async () => {
    f.calls.push('get');
    return {release, status: 'ready', updatedAt: Date.now()};
  };
  const result = await worker.fetch(new Request('https://worker.test/search/warm', {
    method: 'POST', headers: {'X-Owner-Code': 'fixture-owner'}
  }), f.env, f.ctx);
  assert.equal(result.status, 200);
  assert.equal((await result.json()).skipped, true);
  assert.deepEqual(f.calls, ['get']);
  assert.equal(f.pending.length, 0);
});

test('deployment configuration leaves recurring cache warming unscheduled', async () => {
  const config = await readFile(new URL('../wrangler.toml', import.meta.url), 'utf8');
  assert.match(config, /crons\s*=\s*\[\s*\]/);
});
