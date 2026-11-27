import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../../site/app.js', import.meta.url), 'utf8');
const code = source.slice(source.indexOf('  function topTraceProgress('), source.indexOf('  function sortedTopTraceResults('));
const generation = '10000000-0000-4000-8000-000000000001';
const nextGeneration = '20000000-0000-4000-8000-000000000002';
const flush = () => new Promise(setImmediate);
const row = (status, target = 'omega') => ({
  player: {username: target}, status: 'paused', searchId: `saved-${target}`,
  job: {id: `saved-${target}`, generation, start: 'alpha', target, range: 'all',
    status, policyVersion: 'fresh-search-v2', shortestVerified: false},
});

function fixture(rows) {
  const now = Date.now(), requests = [], records = new Map(), elements = new Map(), statuses = [];
  records.set('top', JSON.stringify({start: 'alpha', policyVersion: 'fresh-search-v2', ts: now, startedAt: now, results: rows}));
  const context = vm.createContext({
    state: {topTraceRunId: 0}, Date, Math, JSON, Promise, performance: {now: () => 0},
    SEARCH_POLICY_VERSION: 'fresh-search-v2', LS_TOP_TRACE_KEY: 'top', LS_ACTIVE_JOB_KEY: 'active', LS_KEY: 'username',
    TOP_TRACE_CONCURRENCY: 6, TOP_TRACE_HARD_LIMIT_MS: 240000, TOP_TRACE_POLL_INTERVAL_MS: 140, SERVER_POLL_RETRY_LIMIT: 3,
    TERMINAL_SEARCH_STATUSES: new Set(['found', 'not_found', 'timeout', 'failed', 'expired']),
    localStorage: {getItem: key => records.get(key) || null, setItem: (key, value) => records.set(key, value)},
    $: key => {
      if (!elements.has(key)) elements.set(key, {value: key === '#search-start' ? 'alpha' : ''});
      return elements.get(key);
    },
    cleanUsernameInput: value => String(value || '').toLowerCase(), newSearchEventId: () => 'manual-fresh-id',
    workerBase: () => 'https://fixture.invalid', savedVerifiedRoute: () => null,
    topTraceCandidates: () => [{username: 'omega'}], resetSearchQueue() {}, showStatus: (kind, message) => statuses.push(message), plainNumber: String,
    serverChainIdentity: chain => chain?.path?.join('>') || '', renderTopTraceCurrentTree: async () => {},
    window: {SavedRoutes: {routeStepCount: chain => chain.path.length - 1}}, pathHasBlockedUser: () => false,
    rememberVerifiedRoute() {}, wait: async () => {},
    fetchJsonWithRetry: async (url, options) => {
      const parsed = new URL(url);
      const body = options.method === 'POST' ? JSON.parse(options.body) : null;
      const id = body?.searchId || parsed.searchParams.get('id');
      const target = body?.target || rows.find(item => item.searchId === id || item.job?.id === id)?.player.username || id.slice('saved-'.length);
      requests.push({url, method: options.method || 'GET', body});
      return {data: {job: {id, generation: body ? nextGeneration : generation,
        start: 'alpha', target, range: 'all', status: 'found', policyVersion: 'fresh-search-v2', shortestVerified: true,
        chain: {found: true, path: ['alpha', target], hops: [{from: 'alpha', to: target, url: 'https://www.chess.com/game/live/1'}]}}}};
    },
  });
  vm.runInContext(code, context);
  return {context, requests, records, statuses};
}

for (const status of ['failed', 'expired', 'timeout', 'found', 'not_found']) {
  test(`page restore cannot restart an acknowledged ${status} top-player attempt`, async () => {
    const f = fixture([row(status)]);
    assert.equal(await f.context.resumeTopPlayersTrace(), false);
    await flush();
    assert.deepEqual(f.requests, []);
    assert.equal(JSON.parse(f.records.get('top')).results[0].job.generation, generation);
  });
}

test('a mixed restored batch polls only accepted active jobs without restarting ended jobs', async () => {
  const f = fixture([row('failed'), row('running', 'beta')]);
  assert.equal(await f.context.resumeTopPlayersTrace(), true);
  await flush(); await flush();
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].method, 'GET');
  assert.equal(new URL(f.requests[0].url).searchParams.get('id'), 'saved-beta');
  const saved = JSON.parse(f.records.get('top')).results;
  assert.equal(saved[0].job.status, 'failed');
  assert.equal(saved[0].job.generation, generation);
  assert.equal(saved[1].status, 'found');
  assert.match(f.statuses.at(-1), /start a new top-player search/i);
  assert.doesNotMatch(f.statuses.at(-1), /reload/i);
});

test('an unanswered pending start is inspected with its original key without resubmitting it', async () => {
  const f = fixture([{player: {username: 'omega'}, status: 'queued', searchId: 'unanswered-id', job: null}]);
  assert.equal(await f.context.resumeTopPlayersTrace(), true);
  await flush(); await flush();
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].method, 'GET');
  assert.equal(new URL(f.requests[0].url).searchParams.get('id'), 'unanswered-id');
});

test('an explicit manual top-player start still admits a fresh search', async () => {
  const f = fixture([row('failed')]);
  await f.context.runTopPlayersTrace();
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].method, 'POST');
  assert.equal(f.requests[0].body.searchId, 'manual-fresh-id');
  assert.equal(JSON.parse(f.records.get('top')).results[0].job.generation, nextGeneration);
});

for (const pending of [
  {player: {username: 'omega'}, status: 'queued', job: null},
  {player: {username: 'omega'}, status: 'queued', searchId: 'bad/id', job: null},
  {player: {username: 'omega'}, status: 'paused', searchId: 'previous-request', job: null},
  {player: {username: 'omega'}, status: 'queued', searchId: 'previous-request', job: {policyVersion: 'old-policy'}},
]) {
  test(`restore does not admit an unacknowledged ${pending.status} row with ${pending.job ? 'old policy' : pending.searchId || 'no persisted key'}`, async () => {
    const f = fixture([pending]);
    assert.equal(await f.context.resumeTopPlayersTrace(), false);
    await flush();
    assert.deepEqual(f.requests, []);
  });
}

test('a mixed restored batch cannot mint a key for its never-started placeholders', async () => {
  const f = fixture([{player: {username: 'omega'}, status: 'queued', job: null}, row('running', 'beta')]);
  assert.equal(await f.context.resumeTopPlayersTrace(), true);
  await flush(); await flush();
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].method, 'GET');
  assert.equal(JSON.parse(f.records.get('top')).results[0].status, 'paused');
});

for (const status of ['failed', 'expired', 'timeout']) {
  test(`an unanswered start that already became ${status} is recovered without a new generation`, async () => {
    const f = fixture([{player: {username: 'omega'}, status: 'queued', searchId: 'unanswered-id', job: null}]);
    f.context.fetchJsonWithRetry = async (url, options) => {
      f.requests.push({url, method: options.method || 'GET'});
      return {data: {job: {...row(status).job, id: 'unanswered-id'}}};
    };
    assert.equal(await f.context.resumeTopPlayersTrace(), true);
    await flush(); await flush();
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].method, 'GET');
    const saved = JSON.parse(f.records.get('top')).results[0];
    assert.equal(saved.job.status, status);
    assert.equal(saved.job.generation, generation);
    assert.equal(await f.context.resumeTopPlayersTrace(), false);
    assert.equal(f.requests.length, 1);
  });
}
