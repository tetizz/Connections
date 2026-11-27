import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import worker, { SearchJobObject, __test as api } from "../src/index.js";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

class AlarmStorage {
  values = new Map();
  alarms = [];
  deletedAlarms = 0;
  alarmAt = null;
  writes = 0;

  async get(key) { return structuredClone(this.values.get(key)); }
  async put(key, value) {
    this.writes++;
    this.values.set(key, structuredClone(value));
  }
  async deleteAll() { this.values.clear(); }
  async getAlarm() { return this.alarmAt; }
  async setAlarm(at) { this.alarmAt = Number(at); this.alarms.push(Number(at)); }
  async deleteAlarm() { this.alarmAt = null; this.deletedAlarms++; }
}

function fixture(t, overrides = {}) {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  globalThis.fetch = async () => { throw new Error("Unexpected network request in retry regression fixture"); };
  const storage = new AlarmStorage();
  const object = new SearchJobObject({ storage }, {});
  const job = api.searchJobShape({
    id: "retry-regression", start: "alpha", target: "omega", range: "all",
    status: "running", createdAt: now, updatedAt: now,
    stats: { fetched: 0, expanded: 0, cached: 0, requests: 0 },
    processingUntil: 0, processingToken: "",
    search: { ...api.initialSearchState("alpha", "omega"), profileChecked: true, fastLaneChecked: true },
    ...overrides,
  });
  return { storage, object, job, clock: () => now, advance: ms => { now += ms; } };
}

test("a legacy active job expires from creation despite recent retry updates and keeps its saved route", async t => {
  const f = fixture(t);
  const chain = { found: true, path: ["alpha", "middle", "omega"], hops: [] };
  const old = { ...f.job, createdAt: f.clock() - api.SEARCH_MAX_LIFETIME_MS - 1, updatedAt: f.clock(), chain };
  delete old.runControl;
  await f.storage.put("job", old);

  const stopped = await f.object.readJob();
  assert.equal(stopped.status, "timeout");
  assert.deepEqual(stopped.chain.path, chain.path);
  assert.equal(stopped.processingToken, "");
  assert.equal(stopped.processingUntil, 0);
  assert.ok(stopped.runControl.stopReason);

  const writes = f.storage.writes;
  const reloaded = new SearchJobObject({ storage: f.storage }, {});
  const claim = await reloaded.applyAction("claim", { token: "late-owner-token", leaseMs: 1000 });
  assert.equal(claim.body.job, null);
  assert.equal((await reloaded.readJob()).status, "timeout");
  assert.equal(f.storage.writes, writes, "re-reading a stopped job must not keep rewriting it");
});

test("an expired persisted alarm stops before attempting another search chunk", async t => {
  const f = fixture(t);
  const old = { ...f.job, createdAt: f.clock() - api.SEARCH_MAX_LIFETIME_MS - 1, updatedAt: f.clock() };
  delete old.runControl;
  await f.storage.put("job", old);
  f.storage.alarmAt = f.clock();
  await f.object.alarm();
  const stopped = await f.object.readJob();
  assert.equal(stopped.status, "timeout");
  assert.equal(stopped.runControl.stopReason, "deadline");
  assert.ok(f.storage.alarmAt > f.clock() + 60000, "only the terminal retention cleanup may remain scheduled");
});

test("a legacy job without its original creation date cannot renew itself on each read", async t => {
  const f = fixture(t);
  const old = { ...f.job, updatedAt: f.clock(), processingUntil: f.clock() + 1000 };
  delete old.createdAt;
  delete old.runControl;
  await f.storage.put("job", old);
  const first = await f.object.readJob();
  assert.equal(first.status, "timeout");
  const deadline = first.runControl.deadlineAt;
  f.advance(1001);
  const next = await new SearchJobObject({ storage: f.storage }, {}).readJob();
  assert.equal(next.status, "timeout");
  assert.equal(next.runControl.deadlineAt, deadline);
});

test("claims and progress patches cannot move the original lifetime deadline", async t => {
  const f = fixture(t);
  await f.object.writeJob(f.job);
  const original = await f.object.readJob();
  const deadline = original.runControl.deadlineAt;
  f.advance(1000);
  await f.object.applyAction("claim", { token: "original-owner-token", leaseMs: 1000 });
  await f.object.applyAction("update-owned", {
    token: "original-owner-token",
    patch: { createdAt: f.clock(), updatedAt: f.clock(), processingToken: "", processingUntil: 0 },
  });
  assert.equal((await f.object.readJob()).runControl.deadlineAt, deadline);
  f.advance(deadline - f.clock() + 1);
  assert.equal((await f.object.readJob()).status, "timeout");
});

test("polling updates cannot reactivate a stopped job or discard its saved route", async t => {
  const f = fixture(t);
  const old = { ...f.job, createdAt: f.clock() - api.SEARCH_MAX_LIFETIME_MS - 1,
    chain: { found: true, path: ["alpha", "middle", "omega"], hops: [] } };
  delete old.runControl;
  await f.storage.put("job", old);
  const stopped = await f.object.readJob();
  await f.object.applyAction("update", { patch: { status: "running", createdAt: f.clock(), chain: null } });
  await f.object.applyAction("write", { job: { ...f.job, status: "running", createdAt: f.clock() } });
  const reloaded = await f.object.readJob();
  assert.equal(reloaded.status, "timeout");
  assert.deepEqual(reloaded.chain.path, stopped.chain.path);
  assert.equal(reloaded.runControl.deadlineAt, stopped.runControl.deadlineAt);
});

test("request, cache-hit, and version churn cannot keep an unproductive job alive", async t => {
  const f = fixture(t);
  await f.object.writeJob(f.job);
  for (let attempt = 0; attempt < api.SEARCH_MAX_NO_PROGRESS_ATTEMPTS + 3; attempt++) {
    const token = `churning-owner-${attempt}`;
    const claimed = (await f.object.applyAction("claim", { token, leaseMs: 1000 })).body.job;
    if (!claimed || claimed.status === "timeout") break;
    await f.object.applyAction("update-owned", {
      token,
      patch: {
        processingToken: "", processingUntil: 0,
        stats: { ...claimed.stats, requests: attempt + 1, cached: attempt + 1 },
        search: { ...claimed.search, pagedVersion: attempt + 1, stalledChunks: attempt + 1 },
      },
    });
    f.advance(1001);
  }
  const stopped = await f.object.readJob();
  assert.equal(stopped.status, "timeout");
  assert.ok(stopped.runControl.stopReason);
  assert.ok(f.clock() - f.job.createdAt < api.SEARCH_MAX_LIFETIME_MS, "the retry cap must stop work before the lifetime cap");
});

test("successful fetched-player progress permits further chunks within the fixed lifetime", async t => {
  const f = fixture(t);
  await f.object.writeJob(f.job);
  for (let attempt = 0; attempt < api.SEARCH_MAX_NO_PROGRESS_ATTEMPTS + 3; attempt++) {
    const token = `progress-owner-${attempt}`;
    const claimed = (await f.object.applyAction("claim", { token, leaseMs: 1000 })).body.job;
    assert.equal(claimed?.status, "running");
    await f.object.applyAction("update-owned", {
      token,
      patch: {
        processingToken: "", processingUntil: 0,
        stats: { ...claimed.stats, fetched: attempt + 1, expanded: attempt + 1 },
      },
    });
    f.advance(1001);
  }
  assert.equal((await f.object.readJob()).status, "running");
});

test("an existing wakeup survives reconstructed callers without duplicate scheduling", async t => {
  const f = fixture(t, { processingToken: "paused-owner-token", processingUntil: Date.now() + 45000 });
  await f.object.writeJob(f.job);
  const at = f.storage.alarmAt;
  const schedules = f.storage.alarms.length;
  const writes = f.storage.writes;
  const resumed = new SearchJobObject({ storage: f.storage }, {});
  await resumed.alarm();
  await resumed.alarm();
  assert.equal(f.storage.alarmAt, at);
  assert.equal(f.storage.alarms.length, schedules);
  assert.equal(f.storage.writes, writes);
});

test("a historical alarm with no accepted job cancels itself without network or cache work", async t => {
  const f = fixture(t);
  await f.storage.put("job", { ...f.job, policyVersion: "historical-policy" });
  f.storage.alarmAt = f.clock();
  const writes = f.storage.writes;
  await f.object.alarm();
  assert.equal(f.storage.alarmAt, null);
  assert.equal(f.storage.alarms.length, 0);
  assert.equal(f.storage.writes, writes);
});

test("public progress updates coalesce while completed results publish immediately", async t => {
  const f = fixture(t);
  const writes = [];
  const env = { GAMES_CACHE: { async put(key, value) { writes.push({ key, job: JSON.parse(value) }); } } };
  await api.writePublicSearchJob(env, f.job);
  await api.writePublicSearchJob(env, f.job);
  f.advance(1000);
  const progress = { ...f.job, updatedAt: f.clock(), progress: "Checked more players", stats: { ...f.job.stats, fetched: 1 } };
  await api.writePublicSearchJob(env, progress);
  assert.equal(writes.length, 1, "duplicate and noncritical progress must share one public snapshot");

  f.advance(10000);
  await api.writePublicSearchJob(env, { ...progress, updatedAt: f.clock() });
  assert.equal(writes.length, 2);
  const completed = { ...progress, status: "found", outcome: "found", updatedAt: f.clock(),
    chain: { found: true, path: ["alpha", "middle", "omega"], hops: [] } };
  await api.writePublicSearchJob(env, completed);
  assert.equal(writes.length, 3, "a completed result bypasses progress throttling");
  assert.equal(writes.at(-1).job.status, "found");
  assert.deepEqual(writes.at(-1).job.chain.path, completed.chain.path);
});

test("a failed public snapshot write remains eligible for an immediate retry", async t => {
  const f = fixture(t);
  let attempts = 0;
  const env = { GAMES_CACHE: { async put() { if (++attempts === 1) throw new Error("fixture storage failure"); } } };
  await assert.rejects(api.writePublicSearchJob(env, f.job), /fixture storage failure/);
  await api.writePublicSearchJob(env, f.job);
  await api.writePublicSearchJob(env, f.job);
  assert.equal(attempts, 2, "only successful persistence may suppress another write");
});

for (const separateInvocationDomain of [false, true]) {
  test(`delayed active snapshots cannot hide a finished result (${separateInvocationDomain ? 'independent modules' : 'same module'})`, async t => {
    const f = fixture(t);
    let providerCalls = 0;
    globalThis.fetch = async () => {providerCalls++; throw new Error('Unexpected snapshot provider request');};
    const records = new Map();
    const writes = [];
    let releaseActive;
    const gate = new Promise(resolve => { releaseActive = resolve; });
    let activeStarted;
    const started = new Promise(resolve => { activeStarted = resolve; });
    const env = {GAMES_CACHE: {
      async get(key) { return records.has(key) ? JSON.parse(records.get(key)) : null; },
      async put(key, value) {
        const snapshot = JSON.parse(value);
        writes.push(snapshot.status);
        if (snapshot.status === 'running') { activeStarted(); await gate; }
        records.set(key, value);
      },
    }};
    const other = separateInvocationDomain
      ? (await import('../src/index.js?snapshot-race-independent-domain')).__test : api;
    const delayed = api.writePublicSearchJob(env, f.job);
    await started;
    const finished = {...f.job, status: 'found', shortestVerified: true,
      chain: {found: true, path: ['alpha', 'middle', 'omega'], hops: []}};
    await other.writePublicSearchJob(env, finished);
    releaseActive();
    await delayed;
    const observed = await other.readPublicSearchJob(env, f.job.id);
    assert.equal(observed.status, 'found');
    assert.equal(observed.shortestVerified, true);
    assert.deepEqual(observed.chain.path, finished.chain.path);
    assert.deepEqual(writes, ['running', 'found'], 'race recovery must not add a KV rewrite loop');
    assert.equal(providerCalls, 0);
  });
}

test('healthy durable job polling does not read public snapshot keys', async t => {
  const f = fixture(t);
  const publicReads = [];
  const env = {
    GAMES_CACHE: {async get(key) {publicReads.push(key); throw new Error('Unexpected KV read');}},
    __SEARCH_JOB_LOCAL: {id: f.job.id, object: {async applyAction() {
      return {body: {job: {...f.job, processingUntil: f.clock() + 10000,
        search: {...f.job.search, pagedSearchRequested: true}}}};
    }}},
  };
  const response = await worker.fetch(new Request(`https://worker.test/search/job?id=${f.job.id}`), env);
  assert.equal(response.status, 200);
  assert.deepEqual(publicReads, []);
});

test('unverified found snapshots stay mutable when the authoritative search resumes', async t => {
  const f = fixture(t);
  const values = new Map();
  const env = {GAMES_CACHE: {
    async get(key) {return values.has(key) ? JSON.parse(values.get(key)) : null;},
    async put(key, value) {values.set(key, value);},
  }};
  const provisional = {...f.job, status: 'found', shortestVerified: false,
    chain: {found: true, path: ['alpha', 'middle', 'omega'], hops: []}};
  await api.writePublicSearchJob(env, provisional);
  const resumed = {...provisional, status: 'running', progress: 'Checking for a shorter route'};
  await api.writePublicSearchJob(env, resumed);
  assert.equal(values.size, 1);
  assert.equal((await api.readPublicSearchJob(env, f.job.id)).status, 'running');
});

test('finished-key fallback accepts stopped routes and retains legacy completed snapshots', async t => {
  const f = fixture(t);
  const values = new Map();
  let writes = 0;
  const env = {GAMES_CACHE: {
    async get(key) {return values.has(key) ? JSON.parse(values.get(key)) : null;},
    async put(key, value) {writes++; values.set(key, value);},
  }};
  const stopped = {...f.job, status: 'timeout',
    runControl: {...f.job.runControl, stopReason: 'no-progress'},
    chain: {found: true, path: ['alpha', 'middle', 'omega'], hops: []}};
  await api.writePublicSearchJob(env, stopped);
  await api.writePublicSearchJob(env, stopped);
  assert.equal(writes, 1);
  const result = await api.readPublicSearchJob(env, f.job.id);
  assert.equal(result.status, 'timeout');
  assert.deepEqual(result.chain.path, stopped.chain.path);
  values.clear();
  values.set(api.searchPublicJobKey(f.job.id), JSON.stringify(api.publicSearchJob(stopped)));
  assert.equal((await api.readPublicSearchJob(env, f.job.id)).status, 'timeout');
});

test('unreadable, unsupported and malformed finished snapshots preserve valid legacy fallback', async t => {
  const f = fixture(t);
  const valid = api.publicSearchJob(f.job);
  const finished = {...valid, status: 'found', shortestVerified: true};
  for (const bad of [new Error('fixture optional read failure'), {...finished, status: 'unknown'}, {...finished, createdAt: null},
    {...finished, start: ''}, {...finished, target: 'alpha'}]) {
    const env = {GAMES_CACHE: {async get(key) {
      if (key === api.searchPublicJobKey(f.job.id)) return valid;
      if (bad instanceof Error) throw bad;
      return bad;
    }}};
    assert.equal((await api.readPublicSearchJob(env, f.job.id)).status, 'running');
  }
});

test('failed and expired snapshots permit an explicit new search using the same client id', async t => {
  const f = fixture(t);
  for (const status of ['failed', 'expired']) {
    const values = new Map();
    const env = {GAMES_CACHE: {
      async get(key) {return values.has(key) ? JSON.parse(values.get(key)) : null;},
      async put(key, value) {values.set(key, value);},
    }};
    const prior = {...f.job, status};
    values.set(api.searchJobKey(f.job.id), JSON.stringify(prior));
    await api.writePublicSearchJob(env, prior);
    const response = await worker.fetch(new Request('https://worker.test/search/start', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({searchId: f.job.id, start: 'different', target: 'omega', range: 'all', restartGeneration: prior.generation ?? null}),
    }), env);
    assert.equal(response.status, 202);
    assert.ok([...values.keys()].every(key => !key.startsWith('search:public-finished:')),
      'restartable failures must use the mutable snapshot key');
    const resumed = await api.readPublicSearchJob(env, f.job.id);
    assert.equal(resumed.status, 'queued');
    assert.equal(resumed.start, 'different');
  }
});

test('a new creation epoch can reuse an expired job id without being masked by its old result', async t => {
  const f = fixture(t);
  const values = new Map();
  const env = {GAMES_CACHE: {
    async get(key) {return values.has(key) ? JSON.parse(values.get(key)) : null;},
    async put(key, value) {values.set(key, value);},
  }};
  await api.writePublicSearchJob(env, {...f.job, status: 'found', shortestVerified: true,
    chain: {found: true, path: ['alpha', 'middle', 'omega'], hops: []}});
  f.advance(1000);
  const restarted = {...f.job, status: 'queued', createdAt: f.clock(), updatedAt: f.clock()};
  await api.writePublicSearchJob(env, restarted);
  assert.equal((await api.readPublicSearchJob(env, f.job.id)).status, 'queued');
});

test('search start reports the authoritative native outcome before scheduling background work', async t => {
  const f = fixture(t);
  await f.storage.deleteAll();
  const values = new Map();
  const env = {
    GAMES_CACHE: {
      async get(key) {return values.has(key) ? JSON.parse(values.get(key)) : null;},
      async put(key, value) {values.set(key, value);},
    },
    __SEARCH_JOB_LOCAL: {id: f.job.id, object: {async applyAction(action, body) {
      if (action === 'start') f.advance(api.SEARCH_MAX_LIFETIME_MS + 1000);
      return f.object.applyAction(action, body);
    }}},
  };
  const background = [];
  const response = await worker.fetch(new Request('https://worker.test/search/start', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({searchId: f.job.id, start: 'alpha', target: 'omega', range: 'all'}),
  }), env, {waitUntil(promise) {background.push(promise);}});
  await Promise.all(background);
  const {job: reported} = await response.json();
  const saved = await f.object.readJob();
  assert.equal(saved.status, 'timeout');
  assert.equal(reported.status, saved.status);
  assert.deepEqual(reported.runControl, saved.runControl);
  assert.equal(background.length, 0, 'a terminal authoritative outcome must not queue work');
});

test('a fallback without a valid creation time cannot replace a finished result', async t => {
  const f = fixture(t);
  const records = new Map();
  const env = {GAMES_CACHE: {
    async get(key) {return records.get(key) ?? null;},
    async put(key, value) {records.set(key, JSON.parse(value));},
  }};
  await api.writePublicSearchJob(env, {...f.job, status: 'found', shortestVerified: true});
  f.advance(1000);
  records.set(api.searchPublicJobKey(f.job.id), {...api.publicSearchJob(f.job), createdAt: null});
  assert.equal((await api.readPublicSearchJob(env, f.job.id)).status, 'found');
});
