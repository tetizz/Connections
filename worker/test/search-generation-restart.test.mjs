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
  const cached = new Map(), writes = [];
  const env = {
    GAMES_CACHE: {
      async get(key) { return cached.has(key) ? JSON.parse(cached.get(key)) : null; },
      async put(key, value) { writes.push(key); cached.set(key, String(value)); },
      async delete(key) { cached.delete(key); },
      async list() { return {keys: [], list_complete: true}; },
    },
    __SEARCH_JOB_LOCAL: {id: old.id, object},
  };
  return {
    now, storage, object, old, env, writes, calls: () => providerCalls,
    async start(fields = {}) {
      const response = await worker.fetch(new Request('https://worker.test/search/start', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({searchId: old.id, start: 'alpha', target: 'omega', range: 'all', ...fields}),
      }), env);
      return {response, body: await response.json()};
    },
  };
}

for (const status of ['failed', 'expired']) {
  test(`retrying an ordinary start reuses its saved ${status} generation and consumes no extra writes`, async t => {
    const f = await fixture(t, status);
    const original = await f.object.readJob();
    const {response, body} = await f.start();
    assert.equal(response.status, 200);
    assert.equal(body.reused, true);
    assert.equal(body.job.status, status);
    assert.equal(body.job.generation, oldGeneration);
    assert.deepEqual(await f.object.readJob(), original);
    assert.deepEqual(f.writes, []);
    assert.equal(f.calls(), 0);
  });

  test(`a deliberate ${status} same-ID restart has fresh generation, limits and frontier`, async t => {
    const f = await fixture(t, status);
    const {response, body} = await f.start({restartGeneration: oldGeneration});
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
  await f.start({restartGeneration: oldGeneration});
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
  const outcomes = await Promise.all([f.start({restartGeneration: oldGeneration}), f.start({restartGeneration: oldGeneration})]);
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
  await f.start({restartGeneration: oldGeneration});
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

test('generation-pinned polling returns only the current native attempt', async t => {
  const f = await fixture(t);
  await f.start({restartGeneration: oldGeneration});
  const current = await f.object.readJob();
  await f.storage.put('job', {...current, processingUntil: f.now + 30_000});
  const read = generation => worker.fetch(new Request(
    `https://worker.test/search/job?id=${current.id}&generation=${generation}`), f.env);
  const matching = await read(current.generation);
  assert.equal(matching.status, 200);
  assert.equal((await matching.json()).job.generation, current.generation);
  f.env.GAMES_CACHE.get = async key => {
    if (key === api.searchPublicJobKey(current.id)) return api.publicSearchJob(f.old);
    return null;
  };
  const stale = await read(oldGeneration);
  assert.equal(stale.status, 409);
  assert.equal(f.calls(), 0);
});

test('retrying a deliberate restart cannot restart its replacement even after it fails', async t => {
  const f = await fixture(t);
  const intent = {restartGeneration: oldGeneration};
  assert.equal((await f.start(intent)).response.status, 202);
  const replacement = {...await f.object.readJob(), status: 'failed'};
  await f.storage.put('job', replacement);
  f.writes.length = 0;
  const {response, body} = await f.start(intent);
  assert.equal(response.status, 200);
  assert.equal(body.reused, true);
  assert.equal(body.job.generation, replacement.generation);
  assert.deepEqual(await f.object.readJob(), replacement);
  assert.deepEqual(f.writes, []);
  assert.equal(f.calls(), 0);
});

test('malformed restart admission and a conflicting ordinary replay leave saved work untouched', async t => {
  const f = await fixture(t);
  const original = await f.object.readJob();
  for (const fields of [{restartGeneration: false}, {restartGeneration: ''}, {restartGeneration: oldGeneration, searchId: ''}]) {
    assert.equal((await f.start(fields)).response.status, 400);
  }
  assert.equal((await f.start({start: 'other'})).response.status, 409);
  assert.deepEqual(await f.object.readJob(), original);
  assert.deepEqual(f.writes, []);
  assert.equal(f.calls(), 0);
});

test('an explicit restart cannot recreate a predecessor that has already expired from storage', async t => {
  const f = await fixture(t);
  const applyAction = f.object.applyAction.bind(f.object);
  f.env.__SEARCH_JOB_LOCAL.object = {async applyAction(action, body) {
    if (action === 'start') await f.storage.delete('job');
    return applyAction(action, body);
  }};
  assert.equal((await f.start({restartGeneration: oldGeneration})).response.status, 503);
  assert.equal(await f.object.readJob(), null);
  assert.equal((await f.start({restartGeneration: oldGeneration})).response.status, 409);
  assert.equal(await f.object.readJob(), null);
  assert.equal(f.calls(), 0);
});

test('a stored job for a different ID cannot acknowledge or run the requested search', async t => {
  const f = await fixture(t, 'running');
  const unrelated = {...f.old, id:'unrelated-search'};
  await f.storage.put('job', unrelated);
  f.env.GAMES_CACHE.get = async key => key === api.searchJobKey(f.old.id) ? unrelated : null;
  const {response: started, body} = await f.start();
  assert.equal(started.status, 503);
  assert.equal(body.job, undefined);
  const pending = [];
  const poll = await worker.fetch(new Request(`https://worker.test/search/job?id=${f.old.id}`), f.env,
    {waitUntil(promise) {pending.push(promise);}});
  assert.equal(poll.status, 503);
  assert.equal((await poll.json()).job, undefined);
  assert.deepEqual(pending, []);
  assert.deepEqual(f.writes, []);
  assert.equal(f.calls(), 0);
});

test('a mismatched native start reply is rejected before publishing a public snapshot', async t => {
  const f = await fixture(t);
  await f.storage.delete('job');
  const applyAction = f.object.applyAction.bind(f.object);
  f.env.__SEARCH_JOB_LOCAL.object = {async applyAction(action, body) {
    if (action === 'start') return {status:200, body:{job:{...body.job, id:'unrelated-search'}}};
    return applyAction(action, body);
  }};
  const {response, body} = await f.start();
  assert.equal(response.status, 503);
  assert.equal(body.job, undefined);
  assert.equal(f.writes.some(key => key.startsWith('search:public')), false);
  assert.equal(f.calls(), 0);
});

test('invalid requested generation is rejected before native polling or scheduling', async t => {
  const f = await fixture(t);
  let reads = 0;
  f.env.__SEARCH_JOB_LOCAL.object = {async applyAction() {reads++; throw new Error('should not read');}};
  for (const generation of ['', 'invalid', '11111111-1111-1111-8111-111111111111']) {
    const background = [];
    const response = await worker.fetch(new Request(
      `https://worker.test/search/job?id=${f.old.id}&generation=${generation}`),
    f.env, {waitUntil(promise) {background.push(promise);}});
    await Promise.all(background);
    assert.equal(response.status, 400);
    assert.equal(background.length, 0);
  }
  assert.equal(reads, 0);
  assert.equal(f.calls(), 0);
});

for (const fallback of ['public', 'raw-job']) {
  test(`generation-pinned polling rejects a prior ${fallback} fallback without scheduling`, async t => {
    const f = await fixture(t);
    const requested = '22222222-2222-4222-8222-222222222222';
    const old = {...f.old, status: 'running', createdAt: f.now, updatedAt: f.now,
      runControl: undefined, processingUntil: f.now + 30_000, search: api.initialSearchState('alpha', 'omega')};
    const snapshot = api.publicSearchJob(old);
    f.env.__SEARCH_JOB_LOCAL.object = {async applyAction() {
      if (fallback === 'raw-job') throw new Error('fixture native unavailable');
      return {body: {job: null}};
    }};
    f.env.GAMES_CACHE.get = async key => {
      if (fallback === 'public' && key === api.searchPublicJobKey(old.id)) return snapshot;
      if (fallback === 'raw-job' && key === api.searchJobKey(old.id)) return old;
      return null;
    };
    const background = [];
    const response = await worker.fetch(new Request(
      `https://worker.test/search/job?id=${old.id}&generation=${requested}`),
    f.env, {waitUntil(promise) {background.push(promise);}});
    await Promise.all(background);
    assert.equal(response.status, 503);
    assert.equal(background.length, 0);
    assert.equal(f.calls(), 0);
  });

  test(`matching pinned and legacy polling retain the ${fallback} fallback`, async t => {
    const f = await fixture(t);
    const done = {...f.old, status: 'found', createdAt: f.now, updatedAt: f.now, runControl: undefined,
      shortestVerified: true, chain: {found: true, path: ['alpha', 'middle', 'omega'], hops: []}};
    const snapshot = api.publicSearchJob(done);
    f.env.__SEARCH_JOB_LOCAL.object = {async applyAction() {
      if (fallback === 'raw-job') throw new Error('fixture native unavailable');
      return {body: {job: null}};
    }};
    f.env.GAMES_CACHE.get = async key => {
      if (fallback === 'public' && key === api.searchPublicJobKey(done.id)) return snapshot;
      if (fallback === 'raw-job' && key === api.searchJobKey(done.id)) return done;
      return null;
    };
    for (const suffix of [`&generation=${oldGeneration}`, '']) {
      const response = await worker.fetch(new Request(
        `https://worker.test/search/job?id=${done.id}${suffix}`), f.env);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).job.generation, oldGeneration);
    }
    assert.equal(f.calls(), 0);
  });
}

for (const matchingSlot of ['finished', 'progress']) {
  test(`pinned polling finds matching ${matchingSlot} public data despite another-generation slot`, async t => {
    const f = await fixture(t);
    const matchingGeneration = '22222222-2222-4222-8222-222222222222';
    const publicJob = generation => api.publicSearchJob({
      ...f.old, generation, status: 'found', shortestVerified: true,
      createdAt: f.now, updatedAt: f.now, runControl: undefined,
      chain: {found: true, path: ['alpha', 'middle', 'omega'], hops: []},
    });
    f.env.__SEARCH_JOB_LOCAL.object = {async applyAction() {return {body: {job: null}};}};
    f.env.GAMES_CACHE.get = async key => {
      if (key.startsWith('search:public-finished:')) {
        return publicJob(matchingSlot === 'finished' ? matchingGeneration : oldGeneration);
      }
      if (key === api.searchPublicJobKey(f.old.id)) {
        return publicJob(matchingSlot === 'progress' ? matchingGeneration : oldGeneration);
      }
      return null;
    };
    const response = await worker.fetch(new Request(
      `https://worker.test/search/job?id=${f.old.id}&generation=${matchingGeneration}`), f.env);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).job.generation, matchingGeneration);
    assert.equal(f.calls(), 0);
  });
}
