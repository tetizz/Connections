import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../src/index.js';

function fixture(t, warm = false) {
  const calls = {fetch: 0, storage: 0};
  t.mock.method(globalThis, 'fetch', async input => {
    calls.fetch++;
    return Response.json(String(input).endsWith('/leaderboards') ? {live_rapid: [], live_blitz: [], live_bullet: []} : {players: []});
  });
  const env = {GAMES_CACHE: {
    async get(key) {
      calls.storage++;
      return warm && key.startsWith('titled:') ? {players: ['cacheonlyzz']} : null;
    },
    async put() {calls.storage++;},
    async list() {calls.storage++; return {keys: [], list_complete: true};},
  }};
  const request = query => worker.fetch(new Request(`https://fixture.invalid/suggest?${query}`), env);
  return {calls, request};
}

for (const warm of [false, true]) {
  test(`autocomplete is local on a ${warm ? 'warm' : 'cold'} storage binding`, async t => {
    const f = fixture(t, warm);
    const responses = await Promise.all(['query=hi', 'query=hi', 'query=zz', 'query=cacheonlyzz', 'query=unlikely-unknown-player'].map(f.request));
    assert.ok(responses.every(response => response.status === 200));
    const result = await responses[0].json();
    assert.equal(result.query, 'hi');
    assert.ok(result.suggestions.some(row => row.username === 'hikaru'));
    assert.deepEqual((await responses[3].json()).suggestions, []);
    assert.deepEqual(f.calls, {fetch: 0, storage: 0});
  });
}

test('bundled autocomplete preserves names, ranking, schema and bounded limits', async t => {
  const f = fixture(t);
  const response = await f.request('query=NAK&limit=1');
  const named = await response.json();
  assert.equal(named.query, 'nak');
  assert.equal(named.suggestions[0].username, 'hikaru');
  assert.equal(named.suggestions[0].name, 'Hikaru Nakamura');
  assert.equal(named.suggestions[0].title, 'GM');
  assert.equal(typeof named.suggestions[0].avatar, 'string');
  assert.deepEqual(Object.keys(named.suggestions[0]).sort(), ['avatar', 'country', 'followers', 'name', 'rank', 'score', 'source', 'status', 'title', 'url', 'username']);
  const capped = await (await f.request('query=an&limit=999')).json();
  assert.ok(capped.suggestions.length <= 10);
  const single = await (await f.request('query=an&limit=1')).json();
  assert.equal(single.suggestions.length, 1);
  assert.equal(single.suggestions[0].username, capped.suggestions[0].username);
  const short = await f.request('query=a');
  assert.deepEqual(await short.json(), {query: 'a', suggestions: []});
  assert.equal(short.headers.get('Cache-Control'), 'public, max-age=30');
  assert.equal(response.headers.get('Cache-Control'), 'public, max-age=45');
  assert.deepEqual(f.calls, {fetch: 0, storage: 0});
});

test('autocomplete works without any storage or external service binding', async t => {
  const f = fixture(t);
  const response = await worker.fetch(new Request('https://fixture.invalid/suggest?query=magnus'), {});
  assert.equal(response.status, 200);
  assert.equal((await response.json()).suggestions[0].username, 'magnuscarlsen');
  assert.deepEqual(f.calls, {fetch: 0, storage: 0});
});

test('optional metrics produce no autocomplete log or Analytics Engine writes', async t => {
  const f = fixture(t);
  let logs = 0, points = 0;
  t.mock.method(console, 'log', () => {logs++;});
  const response = await worker.fetch(new Request('https://fixture.invalid/suggest?query=hikaru'), {
    PERFORMANCE_METRICS: true, ANALYTICS: {writeDataPoint() {points++;}},
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).suggestions[0].username, 'hikaru');
  assert.equal(logs, 0);
  assert.equal(points, 0);
  assert.deepEqual(f.calls, {fetch: 0, storage: 0});
});
