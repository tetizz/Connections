import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { SearchJobObject, __test as api } from "../src/index.js";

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
