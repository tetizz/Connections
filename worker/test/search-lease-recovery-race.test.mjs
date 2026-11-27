import assert from 'node:assert/strict';
import test from 'node:test';
import worker, {SearchJobObject, __test as api} from '../src/index.js';

const generation = '11111111-1111-4111-8111-111111111111';

function fixture() {
  const now = Date.now();
  const values = new Map();
  const storage = {
    async get(key) { return structuredClone(values.get(key)); },
    async put(key, value) { values.set(key, structuredClone(value)); },
    async transaction(operation) { return operation(this); },
  };
  const object = new SearchJobObject({storage}, {});
  const observed = api.searchJobShape({
    id: 'lease-recovery-race', generation, start: 'alpha', target: 'omega', range: 'all',
    status: 'running', createdAt: now - 60000, updatedAt: now - 60000,
    processingToken: 'observed-owner', processingUntil: now - 1000,
    search: {...api.initialSearchState('alpha', 'omega'), pagedSearchRequested: true},
    stats: {expanded: 1},
  });
  values.set('job', observed);
  const env = {
    __SEARCH_JOB_LOCAL: {id: observed.id, object},
    GAMES_CACHE: {async get() {return null;}, async put() {}},
  };
  return {now, values, storage, object, observed, env};
}

for (const field of ['processingToken', 'processingUntil', 'updatedAt']) {
  test('stale recovery cannot clear a newer lease ' + field, async () => {
    const f = fixture();
    const latest = {...f.observed, [field]: field === 'processingToken' ? 'replacement-owner' : f.now + 60000};
    f.values.set('job', latest);
    const result = await api.recoverStaleSearchLease(f.env, f.observed.id, f.observed);
    assert.equal(result, null);
    assert.deepEqual(await f.storage.get('job'), latest);
  });
}

test('recovery compares its observed lease again inside the native transaction', async () => {
  const f = fixture();
  const latest = {...f.observed, processingToken: 'replacement-owner', processingUntil: f.now + 60000, updatedAt: f.now};
  f.storage.transaction = async operation => {
    f.values.set('job', latest);
    return operation(f.storage);
  };
  assert.equal(await api.recoverStaleSearchLease(f.env, f.observed.id, f.observed), null);
  assert.deepEqual(await f.storage.get('job'), latest);
});

test('a matching stale lease still recovers without dropping its saved frontier', async () => {
  const f = fixture();
  const recovered = await api.recoverStaleSearchLease(f.env, f.observed.id, f.observed);
  assert.equal(recovered.processingToken, '');
  assert.equal(recovered.processingUntil, 0);
  assert.equal(recovered.generation, generation);
  assert.deepEqual(recovered.search, f.observed.search);
  assert.deepEqual(recovered.stats, f.observed.stats);
});

test('an idle poll does not revoke the active lease acquired after its first read', async t => {
  const f = fixture();
  let providerCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    providerCalls++;
    throw new Error('offline fixture denies provider access');
  });
  const latest = {...f.observed, processingToken: 'replacement-owner', processingUntil: f.now + 60_000, updatedAt: f.now};
  f.values.set('job', latest);
  let initialRead = true;
  f.env.__SEARCH_JOB_LOCAL.object = {
    async applyAction(action, body) {
      if (action === 'read' && initialRead) {
        initialRead = false;
        return {status: 200, body: {job: f.observed}};
      }
      return f.object.applyAction(action, body);
    },
  };
  const response = await worker.fetch(new Request(
    `https://worker.test/search/job?id=${f.observed.id}&generation=${generation}`,
  ), f.env);
  assert.equal(response.status, 200);
  assert.deepEqual(await f.storage.get('job'), latest);
  assert.equal(providerCalls, 0);
});
