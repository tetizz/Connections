import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../../site/app.js', import.meta.url), 'utf8');
const extract = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
const firstGeneration = '10000000-0000-4000-8000-000000000001';
const secondGeneration = '20000000-0000-4000-8000-000000000002';
const job = (generation, status = 'running') => ({
  id: 'test-job', start: 'alpha', target: 'omega', range: 'all', policyVersion: 'fresh-search-v2',
  status, ...(generation === undefined ? {} : {generation}),
  ...(status === 'found' ? {shortestVerified: true, chain: {found: true, path: ['alpha', 'omega'], hops: []}} : {}),
});

function pollFixture(replies, initialJob) {
  const requests = [], merged = [], proofs = [], records = new Map();
  records.set('active', JSON.stringify({id: 'test-job', start: 'alpha', target: 'omega', ...(initialJob?.generation ? {generation: initialJob.generation} : {})}));
  const state = {searchJobs: new Map(initialJob ? [['test-job', initialJob]] : [])};
  const context = vm.createContext({
    state, Date, JSON, URLSearchParams, SEARCH_POLICY_VERSION: 'fresh-search-v2',
    SERVER_SEARCH_HARD_LIMIT_MS: 60000, SERVER_POLL_RETRY_LIMIT: 3,
    TERMINAL_SEARCH_STATUSES: new Set(['found', 'not_found', 'timeout', 'failed', 'expired']),
    LS_ACTIVE_JOB_KEY: 'active', localStorage: {getItem: key => records.get(key) || null, setItem: (key, value) => records.set(key, value)},
    workerBase: () => 'https://fixture.invalid', isCurrent: () => true,
    fetchJsonWithRetry: async url => {
      requests.push(url);
      const next = replies.shift();
      assert.ok(next, 'unexpected extra poll');
      if (next instanceof Error) throw next;
      return {data: {job: next}};
    },
    wait: async () => {}, clearActiveJob() {}, showServerJobProgress() {}, statusText: String,
    mergeSearchJobSnapshot: next => {merged.push(next); state.searchJobs.set(next.id, next); return next;},
    applyServerChain: async next => {proofs.push(next); return true;},
  });
  vm.runInContext(extract('  async function pollServerSearchJob(', '  function mergeSearchJobSnapshot('), context);
  return {context, requests, merged, proofs, records};
}

test('ordinary polling pins a validated generation and reuses it without additional requests', async () => {
  const f = pollFixture([job(firstGeneration), job(firstGeneration, 'found')]);
  const result = await f.context.pollServerSearchJob('test-job');
  assert.equal(result.generation, firstGeneration);
  assert.equal(f.requests.length, 2);
  assert.equal(new URL(f.requests[0]).searchParams.has('generation'), false);
  assert.equal(new URL(f.requests[1]).searchParams.get('generation'), firstGeneration);
  assert.equal(JSON.parse(f.records.get('active')).generation, firstGeneration);
});

for (const replacement of [job(secondGeneration, 'found'), job(undefined, 'found')]) {
  test(`ordinary polling rejects ${replacement.generation ? 'a replacement' : 'a missing'} generation before publication`, async () => {
    const f = pollFixture([replacement], job(firstGeneration));
    await assert.rejects(f.context.pollServerSearchJob('test-job'), error => error.code === 'SEARCH_GENERATION_CHANGED');
    assert.equal(f.merged.length, 0);
    assert.equal(f.proofs.length, 0);
    assert.equal(f.requests.length, 1);
    assert.equal(new URL(f.requests[0]).searchParams.get('generation'), firstGeneration);
  });
}

test('ordinary generation pin survives a retryable outage', async () => {
  const unavailable = Object.assign(new Error('temporarily unavailable'), {status: 503, retryable: true});
  const f = pollFixture([unavailable, job(firstGeneration, 'found')], job(firstGeneration));
  const result = await f.context.pollServerSearchJob('test-job');
  assert.equal(result.generation, firstGeneration);
  assert.equal(f.requests.length, 2);
  assert.ok(f.requests.every(url => new URL(url).searchParams.get('generation') === firstGeneration));
});

test('legacy generationless Worker snapshots still finish an unpinned search', async () => {
  const f = pollFixture([job(undefined, 'found')]);
  assert.equal((await f.context.pollServerSearchJob('test-job')).status, 'found');
  assert.equal(new URL(f.requests[0]).searchParams.has('generation'), false);
});

test('confirmed ordinary replacement stops after one request while retaining its saved pin', async () => {
  const changed = Object.assign(new Error('Search attempt changed.'), {status: 409, retryable: true});
  const f = pollFixture([changed], job(firstGeneration));
  await assert.rejects(f.context.pollServerSearchJob('test-job'), error => error.status === 409);
  assert.equal(f.requests.length, 1);
  assert.equal(f.merged.length, 0);
  assert.equal(JSON.parse(f.records.get('active')).generation, firstGeneration);
});

function topFixture(replies) {
  const requests = [], proofs = [];
  const context = vm.createContext({
    state: {topTraceRunId: 1}, Date, JSON, performance: {now: () => 0},
    SEARCH_POLICY_VERSION: 'fresh-search-v2', TOP_TRACE_HARD_LIMIT_MS: 10000, TOP_TRACE_POLL_INTERVAL_MS: 140,
    SERVER_POLL_RETRY_LIMIT: 3, TERMINAL_SEARCH_STATUSES: new Set(['found', 'not_found', 'timeout', 'failed', 'expired']),
    cleanUsernameInput: value => value, newSearchEventId: () => 'test-job', workerBase: () => 'https://fixture.invalid',
    wait: async () => {}, window: {SavedRoutes: {routeStepCount: route => route.path.length - 1}},
    pathHasBlockedUser: () => false, rememberVerifiedRoute: next => proofs.push(next),
    fetchJsonWithRetry: async (url, options) => {
      requests.push({url, options}); const next = replies.shift();
      assert.ok(next, 'unexpected extra top-player request');
      if (next instanceof Error) throw next;
      return {data: {job: next}};
    },
  });
  vm.runInContext(extract('  async function traceTopCandidate(', '  function sortedTopTraceResults('), context);
  return {context, requests, proofs};
}

test('top-player polling carries the generation acknowledged by start', async () => {
  const f = topFixture([job(firstGeneration), job(firstGeneration, 'found')]);
  const result = await f.context.traceTopCandidate('alpha', {username: 'omega'}, 1);
  assert.equal(result.status, 'found');
  assert.equal(f.requests.length, 2);
  assert.equal(new URL(f.requests[1].url).searchParams.get('generation'), firstGeneration);
});

test('top-player resume pins saved generation and rejects replacement proof', async () => {
  const f = topFixture([job(secondGeneration, 'found')]);
  const result = await f.context.traceTopCandidate('alpha', {username: 'omega'}, 1, {existing: {job: job(firstGeneration)}, pollOnce: true});
  assert.equal(result.status, 'paused');
  assert.equal(f.requests.length, 1);
  assert.equal(new URL(f.requests[0].url).searchParams.get('generation'), firstGeneration);
  assert.equal(f.proofs.length, 0);
  assert.equal(result.job.generation, firstGeneration);
});

test('a deliberate top-player restart adopts its newly acknowledged generation', async () => {
  const f = topFixture([job(secondGeneration), job(secondGeneration, 'found')]);
  const result = await f.context.traceTopCandidate('alpha', {username: 'omega'}, 1, {existing: {job: job(firstGeneration, 'failed')}});
  assert.equal(result.status, 'found');
  assert.equal(result.job.generation, secondGeneration);
  assert.equal(new URL(f.requests[1].url).searchParams.get('generation'), secondGeneration);
});

test('confirmed top-player replacement pauses without retrying or publishing a proof', async () => {
  const f = topFixture([Object.assign(new Error('Search attempt changed.'), {status: 409, retryable: true})]);
  const result = await f.context.traceTopCandidate('alpha', {username: 'omega'}, 1, {existing: {job: job(firstGeneration)}, pollOnce: true});
  assert.equal(result.status, 'paused');
  assert.equal(result.job.generation, firstGeneration);
  assert.equal(f.requests.length, 1);
  assert.equal(f.proofs.length, 0);
});

test('top-player persistence saves generation changes immediately for reload', () => {
  const records = new Map(), writes = [];
  const context = vm.createContext({
    state: {}, Date, JSON, SEARCH_POLICY_VERSION: 'fresh-search-v2', LS_TOP_TRACE_KEY: 'top',
    serverChainIdentity: () => '', localStorage: {setItem(key, value) {records.set(key, value); writes.push(key);}},
  });
  vm.runInContext(extract('  function saveTopTraceBatch(', '  async function resumeTopPlayersTrace('), context);
  const row = {player: {username: 'omega'}, status: 'running', searchId: 'test-job', job: job(firstGeneration)};
  context.saveTopTraceBatch('alpha', [row]);
  row.job = job(secondGeneration);
  context.saveTopTraceBatch('alpha', [row]);
  assert.equal(writes.length, 2);
  assert.equal(JSON.parse(records.get('top')).results[0].job.generation, secondGeneration);
});

test('ordinary reload forwards a saved pin and retains a newly adopted pin after an outage', async () => {
  for (const generation of [undefined, firstGeneration]) {
    const records = new Map([['active', JSON.stringify({id: 'test-job', start: 'alpha', target: 'omega', policyVersion: 'fresh-search-v2', generation, ts: Date.now()})]]);
    const polls = [];
    const context = vm.createContext({
      state: {searchJobs: new Map()}, Date, Math, JSON,
      SEARCH_POLICY_VERSION: 'fresh-search-v2', LS_ACTIVE_JOB_KEY: 'active',
      localStorage: {getItem: key => records.get(key), setItem: (key, value) => records.set(key, value)},
      $: () => ({value: ''}), clearActiveJob() {}, savedVerifiedRoute: () => null,
      showStatus() {}, renderSearchQueue() {},
      pollServerSearchJob: async (id, options) => {
        polls.push({id, generation: options.generation});
        options.onGeneration(firstGeneration);
        const saved = JSON.parse(records.get('active'));
        if (saved.generation === undefined) records.set('active', JSON.stringify({...saved, generation: firstGeneration}));
        throw Object.assign(new Error('unavailable'), {status: 503});
      },
    });
    vm.runInContext(extract('  function saveActiveJob(', '  function clearActiveJob(') +
      extract('  async function resumeActiveSearchJob(', '  function warmSharedCaches('), context);
    await context.resumeActiveSearchJob();
    assert.equal(polls.length, 1);
    assert.equal(polls[0].generation, generation);
    assert.equal(JSON.parse(records.get('active')).generation, firstGeneration);
  }
});

test('pinned cleanup preserves a newer attempt saved by another tab', () => {
  const records = new Map([['active', JSON.stringify({id: 'test-job', generation: secondGeneration})]]);
  const state = {searchJobs: new Map([['test-job', job(secondGeneration)]])};
  const context = vm.createContext({
    state, JSON, LS_ACTIVE_JOB_KEY: 'active', localStorage: {
      getItem: key => records.get(key), removeItem: key => records.delete(key),
    },
  });
  vm.runInContext(extract('  function clearActiveJob(', '  async function resumeActiveSearchJob('), context);
  context.clearActiveJob('test-job', firstGeneration);
  assert.equal(JSON.parse(records.get('active')).generation, secondGeneration);
  assert.equal(state.searchJobs.get('test-job').generation, secondGeneration);
  context.clearActiveJob('test-job', undefined);
  assert.equal(JSON.parse(records.get('active')).generation, secondGeneration);
  assert.equal(state.searchJobs.get('test-job').generation, secondGeneration);
  context.clearActiveJob('test-job', secondGeneration);
  assert.equal(records.has('active'), false);
  assert.equal(state.searchJobs.has('test-job'), false);
  records.set('active', 'invalid fixture');
  context.clearActiveJob();
  assert.equal(records.has('active'), false);
});

test('a fresh pinned attempt ignores a prior generation counters and terminal merge', async () => {
  const previous = {...job(firstGeneration, 'found'), stats: {expanded: 99, cached: 88}};
  const f = pollFixture([job(secondGeneration, 'found')], previous);
  await f.context.pollServerSearchJob('test-job', {generation: secondGeneration});
  const params = new URL(f.requests[0]).searchParams;
  assert.equal(params.get('generation'), secondGeneration);
  assert.equal(params.has('minExpanded'), false);
  assert.equal(params.has('minCached'), false);

  vm.runInContext(extract('  function mergeSearchJobSnapshot(', '  function showServerJobProgress('), f.context);
  f.context.state.searchJobs.set('test-job', previous);
  const next = {...job(secondGeneration), stats: {expanded: 0, cached: 0}};
  assert.equal(f.context.mergeSearchJobSnapshot(next), next);
  assert.equal(f.context.state.searchJobs.get('test-job').status, 'running');
  assert.equal(f.context.state.searchJobs.get('test-job').stats.expanded, 0);
});

test('an old resume outage cannot resave over a newer tab generation', async () => {
  const records = new Map([['active', JSON.stringify({id: 'test-job', generation: firstGeneration, policyVersion: 'fresh-search-v2', ts: Date.now()})]]);
  const statuses = [];
  for (const status of [503, 409]) {
    records.set('active', JSON.stringify({id: 'test-job', generation: firstGeneration, policyVersion: 'fresh-search-v2', ts: Date.now()}));
    const context = vm.createContext({
      state: {searchJobs: new Map()}, Date, Math, JSON,
      SEARCH_POLICY_VERSION: 'fresh-search-v2', LS_ACTIVE_JOB_KEY: 'active',
      localStorage: {getItem: key => records.get(key), setItem: (key, value) => records.set(key, value), removeItem: key => records.delete(key)},
      $: () => ({value: ''}), savedVerifiedRoute: () => null,
      showStatus: (kind, message) => statuses.push(message), renderSearchQueue() {},
      pollServerSearchJob: async () => {
        records.set('active', JSON.stringify({id: 'test-job', generation: secondGeneration}));
        throw Object.assign(new Error('fixture unavailable or replaced'), {status});
      },
    });
    vm.runInContext(extract('  function saveActiveJob(', '  function warmSharedCaches('), context);
    await context.resumeActiveSearchJob();
    assert.equal(JSON.parse(records.get('active')).generation, secondGeneration);
  }
  assert.match(statuses.at(-1), /replaced.*new search/i);
});
