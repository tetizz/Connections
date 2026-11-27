import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../../site/leaderboard.js", import.meta.url), "utf8");
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
const response = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture(transport) {
  const elements = new Map();
  let intersection;
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      innerHTML: "", textContent: "", attributes: {}, listeners: {},
      contains: () => false,
      setAttribute(name, value) { this.attributes[name] = value; },
      addEventListener(name, listener) { this.listeners[name] = listener; },
    });
    return elements.get(id);
  };
  const context = vm.createContext({
    window: { CONNECTIONS_CACHE_API: "https://leaderboard.test" },
    document: { getElementById: element, querySelector: element, querySelectorAll: () => [] },
    IntersectionObserver: class {
      constructor(callback) { intersection = callback; }
      observe() {}
      disconnect() { intersection = undefined; }
    },
    fetch: transport, URL, Date, AbortController, setTimeout, clearTimeout,
    console: { debug() {} },
  });
  vm.runInContext(source, context, { filename: "actual-leaderboard.js" });
  return { leaderboard: context.window.Leaderboard, element, reachLeaderboard: () => intersection([{ isIntersecting: true }]) };
}

test("the last selected leaderboard category owns rows, heading and busy state", async () => {
  const requests = [];
  const f = fixture(url => {
    if (String(url).includes("/profile?")) return Promise.resolve(response({ profile: { username: "profile" } }));
    const pending = deferred(); requests.push(pending); return pending.promise;
  });
  const older = f.leaderboard.load("fastest");
  const latest = f.leaderboard.load("recent");
  requests[1].resolve(response({ category: "recent", entries: [{ username: "new-player", target: "omega", length: 1, ts: Date.now() }] }));
  await latest; await settle();
  requests[0].resolve(response({ category: "fastest", entries: [{ username: "old-player", target: "omega", durationMs: 1, steps: 2, ts: Date.now() }] }));
  await older; await settle();
  assert.equal(f.element("lb-heading").textContent, "Recent discoveries");
  assert.match(f.element("leaderboard-list").innerHTML, /new-player/);
  assert.doesNotMatch(f.element("leaderboard-list").innerHTML, /old-player/);
  assert.equal(f.element("leaderboard-list").attributes["aria-busy"], "false");
});

test("viewing leaderboard rows makes one request and profile buttons remain available", async () => {
  const paths = [];
  const f = fixture(async url => {
    const parsed = new URL(url);
    paths.push(parsed.pathname);
    if (parsed.pathname === "/profile") return response({ profile: { username: "unexpected-prefetch" } });
    const category = parsed.searchParams.get("category");
    return response({ category, entries: [
      { username: "alpha", count: 2, ts: Date.now() },
      { username: "beta", count: 1, ts: Date.now() },
    ] });
  });
  f.leaderboard.init(username => username === "alpha" ? { name: "Alpha Profile", title: "GM" } : null);
  assert.deepEqual(paths, []);
  f.reachLeaderboard();
  await settle();
  assert.deepEqual(paths, ["/leaderboard"], "passive viewing must not request any profiles");
  assert.match(f.element("leaderboard-list").innerHTML, /data-profile-trigger data-profile-user="alpha"/);
  assert.match(f.element("leaderboard-list").innerHTML, /GM<\/span>Alpha Profile/);
  assert.match(f.element("leaderboard-list").innerHTML, /class="lb-path">beta<\/div>/);
  assert.equal(f.element("leaderboard-list").attributes["aria-busy"], "false");
  await f.leaderboard.load("recent");
  assert.deepEqual(paths, ["/leaderboard", "/leaderboard"], "category changes must not request any profiles");
});

test("a failed leaderboard request offers a retry without claiming deployment is missing", async () => {
  let calls = 0;
  const f = fixture(async () => ++calls === 1 ? response({ error: "unavailable" }, 503) : response({ category: "recent", entries: [] }));
  await f.leaderboard.load("recent");
  assert.match(f.element("leaderboard-list").innerHTML, /data-leaderboard-retry/);
  assert.doesNotMatch(f.element("leaderboard-list").innerHTML, /worker is deployed|activates once/i);
  f.element("leaderboard-list").listeners.click({ target: { closest: () => ({}) } });
  await settle();
  assert.equal(calls, 2);
  assert.match(f.element("leaderboard-list").innerHTML, /No recent discoveries yet/);
});

test("submission results distinguish accepted, skipped, HTTP failure and offline outcomes", async t => {
  for (const [name, transport, expected] of [
    ["accepted", async () => response({ ok: true, entry: { start: "alpha" } }), { ok: true }],
    ["unverified", async () => response({ ok: true, skipped: true, reason: "route proofs are not verified" }, 202), { ok: true, skipped: true }],
    ["http failure", async () => response({ error: "try later" }, 429), { ok: false, status: 429 }],
    ["offline", async () => { throw new Error("offline"); }, { ok: false }],
  ]) {
    await t.test(name, async () => {
      const f = fixture(transport);
      const result = await f.leaderboard.submit("alpha", "omega", 1, ["alpha", "middle", "omega"]);
      for (const [key, value] of Object.entries(expected)) assert.equal(result?.[key], value, key);
    });
  }
});
