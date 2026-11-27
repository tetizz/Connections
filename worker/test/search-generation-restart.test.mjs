import assert from 'node:assert/strict';
import test from 'node:test';
import worker, { SearchJobObject, __test as api } from '../src/index.js';

const oldGeneration = '11111111-1111-4111-8111-111111111111';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

class Storage {
  values = new Map();
  alarm = null;
  pending = Promise.resolve();
  async get(key) {
    if (Array.isArray(key)) return new Map(key.filter(item => this.values.has(item))
      .map(item => [item, structuredClone(this.values.get(item))]));
    return structuredClone(this.values.get(key));
  }
  async put(key, value) {
    if (typeof key === 'object') {
      for (const [name, entry] of Object.entries(key)) this.values.set(name, structuredClone(entry));
    } else this.values.set(key, structuredClone(value));
  }
  async delete(keys) {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.values.delete(key);
  }
  async deleteAll() { this.values.clear(); }
  async getAlarm() { return this.alarm; }
  async setAlarm(value) { this.alarm = Number(value); }
  async deleteAlarm() { this.alarm = null; }
  transaction(callback) {
    const operation = this.pending.then(async () => {
      const transaction = new Storage();
      transaction.values = structuredClone(this.values);
      transaction.alarm = this.alarm;
      transaction.deleteAll = async () => { throw new Error('SQLite forbids deleteAll inside a transaction'); };
      const result = await callback(transaction);
      this.values = transaction.values;
      this.alarm = transaction.alarm;
      return result;
    });
    this.pending = operation.catch(() => {});
    return operation;
  }
}

async function fixture(t, status = 'failed', control = {}) {
  const now = 1795788000000;
  t.mock.method(Date, 'now', () => now);
  let providerCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    providerCalls++;
    throw new Error('Unexpected provider request in generation restart fixture');
  });
  const storage = new Storage();
  const old = {
    ...api.searchJobShape({
      id: 'generation-restart', start: 'alpha', target: 'omega', range: 'all',
      status, createdAt: now - 31 * 60 * 1000, updatedAt: now,
      stats: { fetched: 5, expanded: 77, cached: 5, requests: 5 },
      search: {...api.initialSearchState('alpha', 'omega'), pagedSearchRequested: true, pagedSearch: true},
    }),
    generation: oldGeneration,
    runControl: {
      deadlineAt: now - 60_000, attempts: 25, noProgressAttempts: 12,
      progressMarker: 'previous-generation', stopReason: '', ...control,
    },
  };
  await storage.put('job', old);
  const oldFrontier = {
    schema: 1, start: 'alpha', target: 'omega', sinceMonth: '0000/01', version: 9,
    expanded: 77, visited: 80, incomplete: false, best: null,
    terminal: { status: 'not_found', shortestVerified: false },
  };
  await storage.put('full-bfs:v1:meta', oldFrontier);
  await storage.put(`full-bfs:v1:${oldGeneration}:meta`, oldFrontier);
  const object = new SearchJobObject({storage}, {});
  const cached = new Map();
  const env = {
    GAMES_CACHE: {
      async get(key) { return cached.has(key) ? JSON.parse(cached.get(key)) : null; },
      async put(key, value) { cached.set(key, String(value)); },
      async delete(key) { cached.delete(key); },
      async list() { return {keys: [], list_complete: true}; },
    },
    __SEARCH_JOB_LOCAL: {id: old.id, object},
  };
  return {
    now, storage, object, old, env, calls: () => providerCalls,
    async start() {
      const response = await worker.fetch(new Request('https://worker.test/search/start', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({searchId: old.id, start: 'alpha', target: 'omega', range: 'all'}),
      }), env);
      return {response, body: await response.json()};
    },
  };
}

for (const status of ['failed', 'expired']) {
  test(`a deliberate ${status} same-ID restart has fresh generation, limits and frontier`, async t => {
    const f = await fixture(t, status);
    const {response, body} = await f.start();
    assert.equal(response.status, 202);
    const job = await f.object.readJob();
    assert.equal(job.status, 'queued');
    assert.match(job.generation, uuid);
    assert.notEqual(job.generation, oldGeneration);
    assert.equal(job.createdAt, f.now);
    assert.equal(job.runControl.deadlineAt, f.now + api.SEARCH_MAX_LIFETIME_MS);
    assert.equal(job.runControl.attempts, 0);
    assert.equal(job.runControl.noProgressAttempts, 0);
    assert.equal(job.runControl.stopReason, '');
    assert.equal(body.job.status, job.status);

    const token = 'fresh-generation-owner';
    const claimed = await f.object.applyAction('claim', {token, leaseMs: 30_000, generation: job.generation});
    assert.equal(claimed.body.job.status, 'running');
    await f.object.applyAction('update-owned', {
      token, generation: job.generation,
      patch: {search: {...claimed.body.job.search, sinceMonth: '0000/01', pagedSearch: true}},
    });
    const work = await f.object.applyAction('full-bfs-load', {token, generation: job.generation});
    assert.equal(work.body.accepted, true);
    assert.equal(work.body.node, 'alpha');
    assert.equal(work.body.terminal, null);
    assert.equal(work.body.expanded, 0);
    assert.equal(f.calls(), 0);
  });
}

test('an expired-job alarm clears storage and permits a fresh start', async t => {
  const f = await fixture(t);
  const expiredAt = f.now - 8 * 24 * 60 * 60 * 1000;
  await f.storage.put('job', {...f.old, updatedAt: expiredAt, createdAt: expiredAt});
  await f.storage.setAlarm(f.now);
  assert.equal(await f.object.readJob(), null);
  await f.object.alarm();
  assert.equal(f.storage.values.size, 0);
  assert.equal(await f.storage.getAlarm(), null);
  assert.equal((await f.start()).response.status, 202);
  assert.notEqual((await f.object.readJob()).generation, f.old.generation);
  assert.equal(f.calls(), 0);
});

test('late native writes, claims and updates from a previous generation cannot alter a restart', async t => {
  const f = await fixture(t);
  await f.start();
  const current = await f.object.readJob();
  assert.match(current.generation, uuid);
  for (const [action, payload] of [
    ['write', {job: {...f.old, status: 'failed', progress: 'late previous attempt'}}],
    ['write', {job: {...f.old, generation: undefined, status: 'failed', progress: 'late legacy attempt'}}],
    ['claim', {token: 'stale-owner', leaseMs: 30_000, generation: oldGeneration}],
    ['claim', {token: 'legacy-owner', leaseMs: 30_000}],
    ['update', {generation: oldGeneration, patch: {status: 'failed', progress: 'stale update'}}],
    ['update-owned', {generation: oldGeneration, token: 'stale-owner', patch: {status: 'failed'}}],
  ]) {
    await f.object.applyAction(action, payload);
    assert.deepEqual(await f.object.readJob(), current, `stale ${action} changed the fresh generation`);
  }
  assert.equal(f.calls(), 0);
});

test('overlapping same-ID starts admit one generation and reuse it for the other caller', async t => {
  const f = await fixture(t);
  const outcomes = await Promise.all([f.start(), f.start()]);
  assert.deepEqual(outcomes.map(result => result.response.status).sort(), [200, 202]);
  assert.equal(outcomes.filter(result => result.body.reused === true).length, 1);
  const saved = await f.object.readJob();
  assert.match(saved.generation, uuid);
  for (const outcome of outcomes) {
    assert.equal(outcome.body.job.id, saved.id);
    assert.equal(outcome.body.job.createdAt, saved.createdAt);
    assert.equal(outcome.body.job.runControl.deadlineAt, saved.runControl.deadlineAt);
    assert.equal(outcome.body.job.status, 'queued');
  }
  assert.equal(f.calls(), 0);
});

test('a claim whose generation becomes terminal before its transaction cannot reactivate it', async t => {
  const f = await fixture(t);
  await f.start();
  const queued = await f.object.readJob();
  const terminal = {...queued, status: 'failed', progress: 'failed before the claim committed'};
  const transaction = f.storage.transaction.bind(f.storage);
  let interrupted = false;
  f.storage.transaction = callback => {
    if (!interrupted) {
      interrupted = true;
      f.storage.values.set('job', structuredClone(terminal));
    }
    return transaction(callback);
  };
  await f.object.applyAction('claim', {
    token: 'late-claim', leaseMs: 30_000, generation: queued.generation,
  });
  assert.deepEqual(await f.object.readJob(), terminal);
  assert.equal(f.calls(), 0);
});
