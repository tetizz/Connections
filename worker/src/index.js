import {rootBoundAction,rootBoundFresh,unpackRootBound,createTargetNegativeCollector,ThreeHopWitness,rootBoundDigest} from './root-three-hop-bound.js';
import {monthHistoryAction,createMonthHistoryHooks} from './month-history-checkpoint.js';
import {certificateAction, certificateScope, eligibleCertificateJob, startCertificateCollector, unpackCertificate, TwoHopWitness, certificateDigest} from './two-hop-certificate.js';
import {createPerformanceMetrics, requestDimensions} from './performance-metrics.js';
import { bindVerifiedJobSubmission } from './verified-job-submit.js';
import { pagedSearchAction } from './paged-search.js';
import { shareArchiveFetch } from './shared-archive-fetch.js';
import { boundSearchRun, SEARCH_MAX_LIFETIME_MS, SEARCH_MAX_NO_PROGRESS_ATTEMPTS } from './search-run-control.js';

/**
 * Chess Connections Cloudflare Worker
 * -----------------------------------
 * - GET /games?key=username:recent:N caches sanitized Chess.com game rows.
 * - POST /search/start starts a resumable server-side chain search job.
 * - GET /search/job?id=... returns job progress or the final chain.
 * - POST /search/warm prefetches top Chess.com targets and fast-lane route fragments.
 * - POST /share stores a short shareable result; GET /share?id=... reads it.
 * - POST /submit stores found chains for the global leaderboard.
 * - GET /leaderboard ranks middle players by how often they connect chains.
 * - GET /suggest?query=name returns cached username suggestions.
 */

const CHESS_API = "https://api.chess.com/pub/player/";
const WORKER_RELEASE = "2026-11-27-bounded-search-retries-v11";
const SEARCH_POLICY_VERSION = "fresh-search-v2";
const searchJobKey = (id) => `search:job:${SEARCH_POLICY_VERSION}:${id}`;
const searchPublicJobKey = (id) => `search:public:${SEARCH_POLICY_VERSION}:${id}`;
const searchFinishedJobKey = (id) => `search:public-finished:${SEARCH_POLICY_VERSION}:${id}`;
const searchDurableName = (id) => `${SEARCH_POLICY_VERSION}:${id}`;
const searchGeneration = job => job?.generation ?? null;
const validSearchGeneration = value => typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const restartableSearch = job => job?.status === "failed" || job?.status === "expired";
const generationMatches = (job, expected) => searchGeneration(job) === (expected ?? null);
const searchAttemptStamp = job => job ? {
  generation: searchGeneration(job), createdAt: job.createdAt, status: job.status,
} : null;
function liveStoredSearchJob(raw) {
  if (raw?.policyVersion !== SEARCH_POLICY_VERSION ||
      Date.now() - Number(raw.updatedAt || raw.createdAt || 0) >= SEARCH_JOB_TTL_SECONDS * 1000) return null;
  return searchJobShape({...raw, createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : 0});
}
const CACHE_SCHEMA_VERSION = 2;
const CACHED_GAMES_OBSERVED_AT = Symbol("cached-games-observed-at");
const TTL_SECONDS = 7 * 24 * 60 * 60;
const PROFILE_TTL_SECONDS = 7 * 24 * 60 * 60;
const PARTIAL_PROFILE_TTL_SECONDS = 60;
const coldFills = new WeakMap();
const publicSearchWrites = new WeakMap();
const SEARCH_PUBLIC_PROGRESS_INTERVAL_MS = 10000;
let activeColdFills = 0;
async function shareColdFill(binding, key, fill, metrics = null) {
  let entries = coldFills.get(binding);
  if (!entries) { entries = new Map(); coldFills.set(binding, entries); }
  if (entries.has(key)) { metrics?.count("cold_fill_shared"); return entries.get(key); }
  // Bound retained promises; excess distinct keys use the existing request path.
  if (activeColdFills >= 128) { metrics?.count("cold_fill_overflow"); return fill(); }
  metrics?.count("cold_fill_owned");
  activeColdFills++;
  const pending = Promise.resolve().then(fill).finally(() => {
    entries.delete(key); activeColdFills--;
  });
  entries.set(key, pending);
  return pending;
}
function partialProfile(profile) {
  return !!profile?.enrichment && (profile.enrichment.stats !== "fresh" || profile.enrichment.recentGames !== "fresh");
}
const KV_RETENTION_SECONDS = 30 * 24 * 60 * 60;
const MAX_LEADERBOARD_ENTRIES = 1000;
const MAX_SUGGESTIONS = 10;
const TITLED_GROUPS = ["GM", "IM", "FM", "NM", "WGM", "WIM", "WFM", "CM", "WCM"];
const ARCHIVE_CONCURRENCY = 1;
const SUBMIT_WINDOW_SECONDS = 60;
const MAX_SUBMITS_PER_WINDOW = 30;
const MAX_SHARES_PER_WINDOW = 12;
const MAX_ANALYTICS_EVENTS = 120;
const MAX_ANALYTICS_LIMIT = 50;
const MAX_ANALYTICS_EVENTS_PER_WINDOW = 80;
const ANALYTICS_EVENTS_KEY = "analytics:events";
const CHESS_RATE_LIMIT_KEY = "games:ratelimit:chesscom";
const GRAPH_INDEX_KEY = "graph:index:v2";
const GRAPH_INDEX_NODE_LIMIT = 900;
const GRAPH_INDEX_EDGE_LIMIT = 64;
const GRAPH_INDEX_WARM_KEY_SCAN_LIMIT = 10000;
const GRAPH_BRIDGE_CONNECTOR_LIMIT = 600;
const SEARCH_MAX_DEPTH = 63;
const SEARCH_MAX_EXPANSIONS = Number.MAX_SAFE_INTEGER;
const SEARCH_FRONTIER_LIMIT = 1000;
const SEARCH_CHUNK_EXPANSIONS = 512;
const SEARCH_CHUNK_TIME_MS = 5000;
const SEARCH_EXPANSION_CONCURRENCY = 2;
// Each invocation does a short burst, then the job's Durable Object alarm
// continues it without relying on a browser poll.
const SEARCH_BACKGROUND_TIME_MS = 10000;
const SEARCH_LEASE_MS = 24000;
const SEARCH_STALE_LEASE_MS = SEARCH_LEASE_MS + 2000;
const SEARCH_POLL_INLINE_AFTER_MS = SEARCH_STALE_LEASE_MS;
const SEARCH_MAX_STALLED_CHUNKS = 3;
const SEARCH_VISITED_LIMIT = 8000;
const SEARCH_NEXT_FRONTIER_LIMIT = 800;
const SEARCH_CACHE_EDGE_LOOKUP_TIMEOUT_MS = 350;
const SEARCH_FRESH_EDGE_LOOKUP_TIMEOUT_MS = 12000;
const SEARCH_FRESH_EDGE_REQUEST_LIMIT = 160;
const SEARCH_FRESH_EDGE_REQUESTS_PER_CHUNK = 3;
const SEARCH_INDEX_VALIDATIONS_PER_CHUNK = 12;
const SEARCH_EDGE_MAP_LIMIT = 800;
const EDGE_CACHE_MAX_BYTES = 600000;
const GAME_CACHE_SEARCH_MAX_BYTES = 2000000;
const GAME_PROOF_MAX_BYTES = 256000;
const GAME_PROOF_CACHE_TTL_SECONDS = 90 * 24 * 60 * 60;
const ARCHIVE_LIST_CACHE_TTL_SECONDS = 24 * 60 * 60;
const MAX_CHAIN_NODES = 64;
const CACHED_SHORTER_CHECK_REQUESTS = 12;
const CACHED_SHORTER_CHECK_EXPANSIONS = 96;
const CACHED_SHORTER_CHECK_CHUNK_EXPANSIONS = 24;
const CACHED_SHORTER_CHECK_CONCURRENCY = 16;
const CACHED_SHORTER_CHECK_TIME_MS = 4500;
const RECENTLY_VERIFIED_ROUTE_MS = 60 * 1000;
const VISIBLE_SHORTER_CHECK_MIN_STEPS = 4;
const STARTUP_CACHE_BFS_EXPANSIONS = 600;
const STARTUP_CACHE_BFS_TIME_MS = 1600;
const STARTUP_CACHE_BFS_FRONTIER_LIMIT = 500;
const PAIR_CHAIN_TTL_SECONDS = 30 * 24 * 60 * 60;
const START_NO_WINS_TTL_SECONDS = 30 * 60;
const SHARE_TTL_SECONDS = 90 * 24 * 60 * 60;
const SHARE_ID_LENGTH = 8;
const SEARCH_JOB_TTL_SECONDS = 7 * 24 * 60 * 60;
const SEARCH_PUBLIC_JOB_TTL_SECONDS = SEARCH_JOB_TTL_SECONDS;
const SEARCH_DURABLE_READ_TIMEOUT_MS = 700;
const SEARCH_DURABLE_WRITE_TIMEOUT_MS = 2500;
const SEARCH_WINDOW_SECONDS = 60;
const MAX_SEARCH_JOBS_PER_WINDOW = 48;
const WARM_STATUS_KEY = "warm:leaderboard-targets";
const WARM_INTERVAL_SECONDS = 6 * 60 * 60;
const WARM_PLAYER_LIMIT = 36;
const WARM_ROUTE_LIMIT = 500;
const WARM_VERIFY_ROUTE_LIMIT = 12;
const WARM_VERIFY_TIME_MS = 22000;
const FAST_LANE_FRAGMENT_LIMIT = 200;
const START_LANE_FRAGMENT_LIMIT = 300;
const COMMON_WARM_TARGETS = ["magnuscarlsen", "hikaru", "danielnaroditsky", "fabianocaruana", "gothamchess"];
const BLOCKED_USERNAMES = new Set([String.fromCharCode(108, 111, 117, 105, 115, 95, 102, 108, 111, 121, 100)]);
const RATE_LIMIT_COOLDOWN_SECONDS = 90;
const FETCH_RETRIES = 2;
const FETCH_TIMEOUT_MS = 7000;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Accept, Content-Type, X-Owner-Code",
};

export class SearchJobObject {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    let body = {};
    if (request.method !== "GET") {
      try {
        body = await request.json();
      } catch {
        body = {};
      }
    }
    const result = await this.applyAction(url.pathname.slice(1), body);
    return json(result.body, result.status, "no-store");
  }

  async applyAction(action, body = {}) {
    if (!["read", "start", "write", "claim", "update", "update-owned"].includes(action)) {
      const current = await this.readJob();
      if (current?.runControl?.stopReason) {
        return { status: 200, body: { accepted: false } };
      }
    }
    if (['full-bfs-load','full-bfs-stage','full-bfs-advance','full-bfs-defer'].includes(action)) {
      return {status:200,body:await pagedSearchAction(this.state.storage,action,body)};
    }
    if (['root-three-start-commit','root-three-start-read','root-three-read','root-three-commit'].includes(action)) {
      try { return {status:200,body:await rootBoundAction(this.state.storage,action,body)}; }
      catch { return {status:200,body:{accepted:false}}; }
    }
    if (action === 'month-history-read' || action === 'month-history-commit') {
      try { return {status:200,body:await monthHistoryAction(this.state.storage,action,body)}; }
      catch { return {status:200,body:{accepted:false}}; }
    }
    if (action === 'twohop-commit' || action === 'twohop-read') {
      try { return {status:200, body:await certificateAction(this.state.storage, action, body)}; }
      catch { return {status:200, body:{accepted:false}}; }
    }
    if (action === "read") {
      return { status: 200, body: { job: await this.readJob() } };
    }
    if (action === "start") {
      const requested = searchJobShape(body.job);
      if (!requested?.generation) return { status: 400, body: { error: "invalid search attempt" } };
      const saved = await this.startJob(requested, body.previous);
      return { status: 200, body: { job: saved } };
    }
    if (action === "write") {
      const shaped = searchJobShape(body.job);
      if (!shaped) return { status: 400, body: { error: "invalid job" } };
      const saved = await this.writeJob(shaped);
      return { status: 200, body: { job: saved } };
    }
    if (action === "update") {
      const current = await this.readJob();
      if (!current || !generationMatches(current, body.generation)) return { status: 200, body: { job: null } };
      if (current.runControl?.stopReason) return { status: 200, body: { job: current } };
      const next = searchJobShape({
        ...current,
        ...(body.patch || {}),
        generation: current.generation,
        stats: body.patch?.stats || current.stats,
        updatedAt: Date.now(),
      });
      if (!next) return { status: 200, body: { job: null } };
      const saved = await this.writeJob(next, false, undefined, body.expectedLease);
      return { status: 200, body: { job: saved } };
    }
    if (action === "claim") {
      const current = await this.readJob();
      if (!current || !generationMatches(current, body.generation) || !isActiveSearchStatus(current.status)) {
        return { status: 200, body: { job: null } };
      }
      const token = cleanAnalyticsId(body.token);
      if (!token) return { status: 200, body: { job: current } };
      if (Number(current.processingUntil || 0) > Date.now() && current.processingToken !== token) {
        return { status: 200, body: { job: current } };
      }
      const next = searchJobShape({
        ...current,
        status: "running",
        processingToken: token,
        processingUntil: Date.now() + Math.max(1000, Number(body.leaseMs) || SEARCH_LEASE_MS),
        updatedAt: Date.now(),
      });
      const saved = await this.writeJob(next, true);
      return { status: 200, body: { job: saved } };
    }
    if (action === "update-owned") {
      const current = await this.readJob();
      const token = cleanAnalyticsId(body.token);
      if (!current || !generationMatches(current, body.generation) || current.runControl?.stopReason || current.processingToken !== token) {
        return { status: 200, body: { job: null } };
      }
      const patch = body.patch || {};
      const next = searchJobShape({
        ...current,
        ...patch,
        generation: current.generation,
        processingToken: patch.processingToken ?? token,
        stats: patch.stats || current.stats,
        updatedAt: Date.now(),
      });
      if (!next) return { status: 200, body: { job: null } };
      const saved = await this.writeJob(next, false, token);
      return { status: 200, body: { job: saved } };
    }
    return { status: 404, body: { error: "not found" } };
  }

  async readJob() {
    const raw = await this.state.storage.get("job");
    const job = liveStoredSearchJob(raw);
    if (!job) return null;
    if (!job.runControl.stopReason || raw.runControl?.stopReason) return job;
    // A deadline read is a write only while it still describes the saved attempt.
    const saved = await this.jobTransaction(async storage => {
      const current = await storage.get("job");
      if (!current || !generationMatches(current, job.generation)) return null;
      const stopped = liveStoredSearchJob(current);
      if (!stopped || !stopped.runControl.stopReason || current.runControl?.stopReason) return stopped;
      await storage.put("job", stopped);
      await this.scheduleAlarm(stopped, storage);
      return stopped;
    });
    return saved;
  }

  jobTransaction(operation) {
    const storage = this.state.storage;
    return typeof storage.transaction === "function" ? storage.transaction(operation) : operation(storage);
  }

  async startJob(requested, previous) {
    const saved = await this.jobTransaction(async storage => {
      const current = liveStoredSearchJob(await storage.get("job"));
      if (current && (generationMatches(current, requested.generation) || !restartableSearch(current) || !previous ||
          previous.status !== current.status || previous.createdAt !== current.createdAt ||
          !generationMatches(current, previous.generation))) return current;
      if (Date.now() - requested.createdAt >= SEARCH_JOB_TTL_SECONDS * 1000) return null;
      await storage.put("job", requested);
      await this.scheduleAlarm(requested, storage);
      return requested;
    });
    return saved;
  }

  async writeJob(job, claim = false, expectedToken, expectedLease) {
    const saved = await this.jobTransaction(async storage => {
      const raw = await storage.get("job");
      const current = raw?.policyVersion === SEARCH_POLICY_VERSION ? raw : null;
      if (!generationMatches(current, job.generation) ||
          (expectedToken !== undefined && current?.processingToken !== expectedToken)) return null;
      if (!matchesSearchLease(current, expectedLease)) return null;
      if ((claim || expectedToken !== undefined) && !isActiveSearchStatus(current?.status)) return null;
      if (claim && current?.processingToken !== job.processingToken &&
          Number(current?.processingUntil || 0) > Date.now()) return current;
      const next = boundSearchRun(job, current, claim);
      await storage.put("job", next);
      await this.scheduleAlarm(next, storage);
      return next;
    });
    return saved;
  }

  async scheduleAlarm(job, storage) {
    if (!storage) {
      return this.jobTransaction(async transaction => {
        const latest = await transaction.get("job");
        if (latest && generationMatches(latest, job.generation)) await this.scheduleAlarm(latest, transaction);
      });
    }
    // This DO is SQLite-backed, where native storage also participates in its transaction.
    const alarms = typeof storage.setAlarm === "function" ? storage : this.state.storage;
    if (typeof alarms.setAlarm === "function") {
      const expiresAt = Number(job.updatedAt || job.createdAt || Date.now()) + SEARCH_JOB_TTL_SECONDS * 1000;
      const processingUntil = Number(job.processingUntil || 0);
      const resumeAt = isActiveSearchStatus(job.status)
        ? Math.min(job.runControl.deadlineAt, Math.max(Date.now() + 1000, processingUntil))
        : expiresAt;
      const alarmAt = Math.min(expiresAt, resumeAt);
      const existing = typeof alarms.getAlarm === "function" ? await alarms.getAlarm() : null;
      if (existing == null || Number(existing) !== alarmAt) await alarms.setAlarm(alarmAt);
    }
  }

  async alarm() {
    const job = await this.readJob();
    if (!job) {
      const storage = this.state.storage;
      const latest = liveStoredSearchJob(await storage.get("job"));
      if (latest) {
        await this.scheduleAlarm(latest);
        return;
      }
      // SQLite deleteAll has its own transaction. The input gate protects this
      // read-to-write sequence, with no intervening external I/O.
      await Promise.all([storage.deleteAll(), storage.deleteAlarm?.()]);
      return;
    }
    if (!isActiveSearchStatus(job.status)) {
      await this.scheduleAlarm(job);
      return;
    }
    if (Number(job.processingUntil || 0) > Date.now()) {
      await this.scheduleAlarm(job);
      return;
    }

    const localEnv = Object.assign(Object.create(this.env), {
      __SEARCH_JOB_LOCAL: { id: job.id, object: this },
    });
    try {
      await runSearchJob(localEnv, job);
    } catch (error) {
      console.warn(JSON.stringify({
        event: "search_alarm_failed",
        jobId: job.id,
        message: error?.message || String(error),
      }));
    } finally {
      const latest = await this.readJob();
      if (latest) await this.scheduleAlarm(latest);
    }
  }
}

async function dispatchRequest(request, env, ctx, metrics) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return json({
        ok: true,
        service: "connections-cache",
        release: WORKER_RELEASE,
        ts: Date.now(),
      });
    }

    if (url.pathname === "/games" && request.method === "GET") {
      return handleGames(url, env, metrics);
    }

    if (url.pathname === "/leaderboard" && request.method === "GET") {
      return handleLeaderboard(url, env);
    }

    if (url.pathname === "/profile" && request.method === "GET") {
      return handleProfile(url, env, metrics);
    }

    if (url.pathname === "/suggest" && request.method === "GET") {
      return handleSuggest(url, env);
    }

    if (url.pathname === "/search/start" && request.method === "POST") {
      return handleSearchStart(request, env, ctx);
    }

    if (url.pathname === "/search/job" && request.method === "GET") {
      return handleSearchJob(url, env, ctx);
    }

    if (url.pathname === "/search/warm" && (request.method === "GET" || request.method === "POST")) {
      return handleWarm(url, request, env, ctx);
    }

    if (url.pathname === "/share" && request.method === "POST") {
      return handleShareCreate(request, env);
    }

    if (url.pathname === "/share" && request.method === "GET") {
      return handleShareRead(url, env);
    }

    if (url.pathname === "/submit" && request.method === "POST") {
      return handleSubmit(request, env);
    }

    if (url.pathname === "/analytics/event" && request.method === "POST") {
      return handleAnalyticsEvent(request, env);
    }

    if (url.pathname === "/analytics" && request.method === "GET") {
      return handleAnalytics(url, request, env);
    }

    return json({ error: "not found" }, 404);
}
export default {
  async fetch(request, env, ctx) {
    const enabled=env?.PERFORMANCE_METRICS === "true" || env?.PERFORMANCE_METRICS === true;
    const metrics = enabled ? createPerformanceMetrics(env, requestDimensions(request)) : null;
    try {
      const result = await dispatchRequest(request, env, ctx, metrics);
      metrics?.finish(result.status);
      return result;
    } catch (error) { metrics?.finish(500); throw error; }
  },
  async scheduled(controller, env, ctx) {
    if (env.CACHE_WARMING_ENABLED !== true && env.CACHE_WARMING_ENABLED !== "true") return;
    const metrics=createPerformanceMetrics(env, {handler:"scheduled",route:"/search/warm",method:"OTHER"});
    ctx.waitUntil((async()=>{
      let status=200;
      try {await warmLeaderboardTargets(env);}
      catch(error){
        status=500;
        console.warn(JSON.stringify({
          event: "scheduled_warm_failed",
          scheduledTime: controller?.scheduledTime || Date.now(),
          message: error?.message || String(error),
        }));
      } finally {metrics?.finish(status);}
    })());
  },
};

async function handleGames(url, env, metrics = null) {
  const key = url.searchParams.get("key") || "";
  const parsed = parseGameCacheKey(key);
  if (!parsed) return json({ error: "Invalid cache key" }, 400);

  const kvKey = `games:${key.toLowerCase()}`;
  const cached = await env.GAMES_CACHE.get(kvKey, { type: "json", cacheTtl: 60 });
  const cachedGames = cached?.schema === CACHE_SCHEMA_VERSION && Array.isArray(cached?.games)
    ? cached.games
    : null;
  const cachedAt = Number.isFinite(cached?.ts) ? cached.ts : 0;
  const cacheAge = Date.now() - cachedAt;

  if (cachedGames && cacheAge < TTL_SECONDS * 1000) {
    metrics?.count("cache_fresh");
    return json({ source: "cloudflare-kv", key, games: cached.games });
  }

  metrics?.count("cache_miss");
  const activeLimit = await readRateLimit(env.GAMES_CACHE);
  if (activeLimit && cachedGames) {
    metrics?.count("cooldown");metrics?.count("cache_stale");
    return staleGames(key, cachedGames, activeLimit.retryAfter);
  }
  if (activeLimit) {
    metrics?.count("cooldown");
    return rateLimited(key, activeLimit.retryAfter);
  }

  try {
    const games = await shareColdFill(env.GAMES_CACHE, kvKey, async () => {
      const rows = await fetchGames({...parsed, metrics}, env);
      await putGamesCache(env.GAMES_CACHE, kvKey, parsed, rows);
      return rows;
    }, metrics);
    return json({ source: "chess.com", key, games });
  } catch (error) {
    if (isRateLimitError(error)) {
      const retryAfter = await rememberRateLimit(env.GAMES_CACHE, error.retryAfter, error.retryUntil);
      if (cachedGames) {metrics?.count("cache_stale");return staleGames(key, cachedGames, retryAfter);}
      return rateLimited(key, retryAfter);
    }

    console.warn(JSON.stringify({
      event: "games_upstream_error",
      key,
      message: error?.message || String(error),
    }));
    if (cachedGames) {metrics?.count("cache_stale");return staleGames(key, cachedGames, 60, "upstream-error");}
    return json({
      error: "Chess.com is unavailable right now. Try again shortly.",
      key,
    }, 502, "no-store");
  }
}

async function handleLeaderboard(url, env) {
  const limit = Math.min(parseInt(url.searchParams.get("limit") || "50", 10), 200);
  const category = cleanLeaderboardCategory(url.searchParams.get("category"));
  const [rawChains, rawEvents] = await Promise.all([
    env.GAMES_CACHE.get("leaderboard:entries", "json"),
    env.GAMES_CACHE.get(ANALYTICS_EVENTS_KEY, "json"),
  ]);
  const chains = normalizeEntries(rawChains || []);
  const events = normalizeAnalyticsEvents(rawEvents || []);
  const entries = leaderboardForCategory(category, chains, events);
  return json({
    category,
    entries: entries.slice(0, limit),
    total: entries.length,
    chainTotal: chains.length,
  }, 200, "no-store");
}

async function handleProfile(url, env, metrics = null) {
  const username = cleanUsername(url.searchParams.get("username"));
  if (!username) return json({ error: "Invalid username" }, 400);
  if (isBlockedUsername(username)) return json({ error: "Profile unavailable" }, 404, "no-store");

  const kvKey = `profile:${username}`;
  const cached = await env.GAMES_CACHE.get(kvKey, { type: "json", cacheTtl: 60 });
  const cachedProfile = cached?.profile && typeof cached.profile === "object"
    ? cached.profile
    : null;
  const cachedAt = Number.isFinite(cached?.ts) ? cached.ts : 0;

  if (cachedProfile && cachedProfile.stats && Array.isArray(cachedProfile.recentGames) &&
      Date.now() - cachedAt < (partialProfile(cachedProfile) ? PARTIAL_PROFILE_TTL_SECONDS : PROFILE_TTL_SECONDS) * 1000) {
    metrics?.count("cache_fresh");
    return json({ source: "cloudflare-kv", profile: cachedProfile, partial: partialProfile(cachedProfile) }, 200,
      partialProfile(cachedProfile) ? "public, max-age=60" : null);
  }

  metrics?.count("cache_miss");
  const activeLimit = await readRateLimit(env.GAMES_CACHE);
  if (activeLimit) {
    metrics?.count("cooldown");if(cachedProfile)metrics?.count("cache_stale");
    return cachedProfile
      ? json({source:"cloudflare-kv-stale",profile:cachedProfile,stale:true,partial:partialProfile(cachedProfile),retryAfter:activeLimit.retryAfter},200,"public, max-age=30",{"Retry-After":String(activeLimit.retryAfter)})
      : json({error:"Chess.com rate limited this request. Try again shortly.",username,retryAfter:activeLimit.retryAfter},429,"no-store",{"Retry-After":String(activeLimit.retryAfter)});
  }
  try {
    const profile = await shareColdFill(env.GAMES_CACHE, kvKey, async () => {
      const value = await fetchProfileDetails(username, env, cachedProfile, metrics);
      await env.GAMES_CACHE.put(kvKey, JSON.stringify({ ts: Date.now(), profile: value }), {
        expirationTtl: KV_RETENTION_SECONDS,
        metadata: { username, type: "profile" },
      });
      return value;
    }, metrics);
    if (partialProfile(profile)) metrics?.count("partial_enrichment");
    return json({ source: "chess.com", profile, partial: partialProfile(profile) },200,
      partialProfile(profile) ? "public, max-age=60" : null);
  } catch (error) {
    console.warn(JSON.stringify({
      event: "profile_upstream_error",
      username,
      message: error?.message || String(error),
    }));
    if (isMissingProfileError(error)) {
      return json({
        error: "Chess.com player not found.",
        username,
      }, 404, "no-store");
    }
    if (isRateLimitError(error)) {
      const retryAfter = await rememberRateLimit(env.GAMES_CACHE, error.retryAfter, error.retryUntil);
      if (cachedProfile) {
        metrics?.count("cache_stale");
        return json({
          source: "cloudflare-kv-stale",
          profile: cachedProfile,
          stale: true,
          retryAfter,
        }, 200, "public, max-age=30", { "Retry-After": String(retryAfter) });
      }
      return json({
        error: "Chess.com rate limited this request. Try again shortly.",
        username,
        retryAfter,
      }, 429, "no-store", { "Retry-After": String(retryAfter) });
    }
    if (cachedProfile) {
      metrics?.count("cache_stale");
      return json({ source: "cloudflare-kv-stale", profile: cachedProfile, stale: true }, 200, "public, max-age=60");
    }
    return json({
      error: "Chess.com profile is unavailable right now.",
      username,
    }, 502, "no-store");
  }
}

async function handleSuggest(url, env) {
  const query = cleanPartialUsername(url.searchParams.get("query"));
  const parsedLimit = parseInt(url.searchParams.get("limit") || "6", 10);
  const limit = Math.max(1, Math.min(MAX_SUGGESTIONS, Number.isFinite(parsedLimit) ? parsedLimit : 6));
  if (query.length < 2) {
    return json({ query, suggestions: [] }, 200, "public, max-age=30");
  }

  const seen = new Map();
  const add = (profile, source = "cloudflare") => {
    const suggestion = suggestionShape(profile, source);
    if (isBlockedUsername(suggestion?.username)) return;
    if (!suggestion || !matchesSuggestion(suggestion, query)) return;
    const existing = seen.get(suggestion.username);
    if (!existing || suggestionScore(suggestion, query) > suggestionScore(existing, query)) {
      seen.set(suggestion.username, suggestion);
    }
  };

  const entries = normalizeEntries(await env.GAMES_CACHE.get("leaderboard:entries", "json") || []);
  for (const entry of entries) {
    for (const username of entry.path || []) {
      if (seen.size >= limit * 3) break;
      if (username.includes(query)) add({ username }, "recent chain");
    }
  }

  await addProfilesFromKV(env, query, seen, limit * 3);
  await addLeaderboardSuggestions(query, seen, limit * 3, env);
  await addTitledSuggestions(env, query, seen, limit * 4);

  const missingProfiles = [...seen.values()]
    .filter((item) => !item.avatar && !item.name && !item.profileComplete)
    .slice(0, limit);
  await runThrottled(missingProfiles.map((item) => async () => {
    const profile = await readOrFetchProfile(env, item.username);
    if (profile) add(profile, item.source || "cloudflare");
  }), 2);

  if (query.length >= 3 && !seen.has(query)) {
    const exact = await readOrFetchProfile(env, query);
    if (exact && !isBlockedUsername(query)) add(exact, "exact match");
  }

  const suggestions = [...seen.values()]
    .filter((item) => matchesSuggestion(item, query))
    .filter((item) => !isBlockedUsername(item.username))
    .sort((a, b) => suggestionScore(b, query) - suggestionScore(a, query) || a.username.localeCompare(b.username))
    .slice(0, limit);

  return json({ query, suggestions }, 200, "public, max-age=45");
}

async function handleSearchStart(request, env, ctx) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const rateLimitKey = `search:ratelimit:${ip}`;

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "bad json" }, 400);
  }

  const start = cleanUsername(body?.start);
  const target = cleanUsername(body?.target);
  const range = cleanRange(body?.range) || "auto";
  const id = cleanAnalyticsId(body?.searchId || body?.jobId || body?.id) || crypto.randomUUID();
  if (!start || !target || start === target) return json({ error: "missing fields" }, 400);

  const existing = await readSearchJob(env, id);
  if (existing && !restartableSearch(existing)) {
    if (existing.start !== start || existing.target !== target || existing.range !== range) {
      return json({
        error: "search id already belongs to a different player pair",
      }, 409, "no-store");
    }
    return json({ ok: true, job: publicSearchJob(existing), reused: true }, 200, "no-store");
  }

  // New searches never treat historical derived routes as answers.
  {
    const submitWindow = await readSubmitWindow(env.GAMES_CACHE, rateLimitKey);
    if (submitWindow.count >= MAX_SEARCH_JOBS_PER_WINDOW) {
      const retryAfter = Math.max(
        1,
        SEARCH_WINDOW_SECONDS - Math.floor((Date.now() - submitWindow.startedAt) / 1000),
      );
      return json({
        error: "too many searches, wait a moment",
        retryAfter,
      }, 429, "no-store", { "Retry-After": String(retryAfter) });
    }
    await env.GAMES_CACHE.put(rateLimitKey, JSON.stringify({
      startedAt: submitWindow.startedAt,
      count: submitWindow.count + 1,
    }), { expirationTtl: SEARCH_WINDOW_SECONDS * 2 });
  }

  const incumbent = await readVerifiedPairForDisplay(env, start, target, range).catch(() => null);
  const requestedJob = searchJobShape({
    id,
    generation: crypto.randomUUID(),
    start,
    target,
    range,
    // Every new-policy search starts without a historical route answer.
    status: "queued",
    progress: incumbent ? "Showing the last verified route; queued a full search for a shorter one." : "Queued full-history search",
    stats: { fetched: 0, requests: 0, cached: 0, expanded: 0 },
    chain: incumbent?.chain || null,
    players: incumbent?.players || {},
    refreshCached: false,
    cachedAt: incumbent?.verifiedAt || null,
    search: { ...initialSearchState(start, target), fastLaneChecked: true, pagedSearchRequested: true },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  const job = await startSearchJob(env, requestedJob, existing);
  if (!job) {
    return json({ error: "Search start was not confirmed. Retry with the same search ID.", jobId: id }, 503, "no-store");
  }
  if (!generationMatches(job, requestedJob.generation)) {
    if (job.start !== start || job.target !== target || job.range !== range) {
      return json({ error: "search id already belongs to a different player pair" }, 409, "no-store");
    }
    return json({ ok: true, job: publicSearchJob(job), reused: true }, 200, "no-store");
  }
  if (ctx?.waitUntil && isActiveSearchStatus(job.status)) {
    ctx.waitUntil(runSearchJob(env, job).catch((error) => {
      console.warn(JSON.stringify({
        event: "search_start_background_failed",
        jobId: job.id,
        start: job.start,
        target: job.target,
        message: error?.message || String(error),
      }));
    }));
  }

  return json({ ok: true, job: publicSearchJob(job) }, 202, "no-store");
}

async function tryStartupFastLane(env, { id, start, target, range }) {
  return null; // Historical startup answers are not admitted under the fresh policy.
  const startedAt = Date.now();
  const stats = { fetched: 0, requests: 0, cached: 0, expanded: 0 };
  const job = searchJobShape({
    id,
    start,
    target,
    range,
    status: "running",
    progress: "Checking fast lanes.",
    stats,
    search: initialSearchState(start, target),
    createdAt: startedAt,
    updatedAt: startedAt,
  });
  if (!job) return null;

  const fastLane = await tryCachedRouteLanes(env, job, stats, Number.POSITIVE_INFINITY);
  const base = {
    ...job,
    stats,
    processingUntil: 0,
    processingToken: "",
    startedAt,
    durationMs: Date.now() - startedAt,
    updatedAt: Date.now(),
  };
  if (fastLane?.notFound) {
    return {
      job: searchJobShape({
        ...base,
        status: "not_found",
        outcome: "not_found",
        progress: fastLane.progress || "No connection found in this search.",
      }),
    };
  }
  if (!fastLane?.chain?.path?.length) return null;

  const targetProfile = await readOrFetchProfile(env, target).catch(() => null);
  const chain = {
    target,
    display: targetProfile?.name || targetProfile?.username || target,
    found: true,
    length: Math.max(0, fastLane.chain.path.length - 1),
    path: fastLane.chain.path,
    hops: cleanHopList(fastLane.chain.hops),
    quality: routeQuality(fastLane.chain, stats, fastLane.source || "startup-fast-lane"),
  };
  return {
    job: searchJobShape({
      ...base,
      status: "found",
      outcome: "found",
      progress: fastLane.source === "direct-recent-win" || fastLane.source === "direct-cached-win"
        ? `Found a direct win from ${start} to ${target}.`
        : `Found ${start} to ${target} through a warmed route.`,
      chain,
      players: targetProfile ? { [target]: targetProfile } : {},
    }),
  };
}

function bestPairChain(candidates) {
  let best = null;
  for (const candidate of candidates || []) {
    if (!candidate?.chain?.found) continue;
    if (!best || isPairShorterThan(candidate, best) || isPairFresherTie(candidate, best)) {
      best = candidate;
    }
  }
  return best;
}

function isPairShorterThan(candidate, current) {
  const candidateSteps = chainStepCount(candidate?.chain);
  const currentSteps = chainStepCount(current?.chain);
  if (!Number.isFinite(candidateSteps)) return false;
  if (!Number.isFinite(currentSteps)) return true;
  return candidateSteps < currentSteps;
}

function isPairFresherTie(candidate, current) {
  const candidateSteps = chainStepCount(candidate?.chain);
  const currentSteps = chainStepCount(current?.chain);
  if (!Number.isFinite(candidateSteps) || candidateSteps !== currentSteps) return false;
  const candidateTs = Number(candidate?.checkedAt || candidate?.savedAt || 0);
  const currentTs = Number(current?.checkedAt || current?.savedAt || 0);
  return candidateTs > currentTs;
}

async function promoteStartupCachedPairs(env, pairs) {
  return null; // Historical route promotion is disabled for the fresh-search policy.

  const {
    id,
    start,
    target,
    range,
    storedPair,
    cachedPair,
  } = pairs;
  if (!cachedPair?.chain?.found) return;
  if (storedPair?.chain?.found && !isPairShorterThan(cachedPair, storedPair)) return;
  await writeStartupPair(env, {
    id,
    start,
    target,
    range,
    pair: cachedPair,
    cached: 2,
    fragments: true,
  });
}

async function writeStartupPair(env, { id, start, target, range, pair, cached = 0, fragments = false }) {
  if (!pair?.chain?.found) return;
  const job = {
    id,
    start,
    target,
    range,
    status: "found",
    chain: pair.chain,
    players: pair.players || {},
    stats: { fetched: 0, requests: 0, cached, expanded: 0 },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  await writePairChain(env, job);
  if (fragments) await writeFastLaneFragments(env, job);
}

class SearchAttemptChanged extends Error {}

function searchStatusUnavailable(id) {
  return json({ error: "Search status is temporarily unavailable. Retry shortly.", jobId: id }, 503, "no-store");
}

async function handleSearchJob(url, env, ctx) {
  const id = cleanAnalyticsId(url.searchParams.get("id"));
  if (!id) return json({ error: "missing id" }, 400, "no-store");
  const generation = url.searchParams.get("generation");
  if (generation !== null && !validSearchGeneration(generation)) {
    return json({ error: "invalid search generation" }, 400, "no-store");
  }
  const minExpanded = cleanNonNegativeNumber(url.searchParams.get("minExpanded"), SEARCH_MAX_EXPANSIONS) || 0;
  const minCached = cleanNonNegativeNumber(url.searchParams.get("minCached"), 100000) || 0;
  try {
    let job = await readSearchJob(env, id, generation);
    if (!job) {
      const publicJob = await readPublicSearchJob(env, id, generation);
      if (publicJob) {
        if (ctx?.waitUntil && isActiveSearchStatus(publicJob.status)) {
          ctx.waitUntil(kickSearchJobChunk(env, id, {generation: searchGeneration(publicJob)}).catch((error) => {
            console.warn(JSON.stringify({
              event: "public_search_poll_kick_failed",
              jobId: id,
              message: error?.message || String(error),
            }));
          }));
        }
        return json({ ok: true, job: publicJob }, 200, "no-store");
      }
      return generation ? searchStatusUnavailable(id) : json({ error: "job not found" }, 404, "no-store");
    }
    if (isStaleForClient(job, minExpanded, minCached)) {
      job = await readSearchJobAtLeast(env, id, minExpanded, minCached, generation) || job;
    }
    const activeIdleMs = isActiveSearchStatus(job.status)
      ? Date.now() - Number(job.updatedAt || job.createdAt || 0)
      : 0;
    job = await recoverStaleSearchLease(env, id, job) || job;
    if (isActiveSearchStatus(job.status) &&
        Date.now() >= Number(job.processingUntil || 0)) {
      if (activeIdleMs >= SEARCH_POLL_INLINE_AFTER_MS) {
        job = await kickSearchJobChunk(env, id, {timeBudgetMs: SEARCH_CHUNK_TIME_MS, generation: searchGeneration(job)}) ||
          await readSearchJob(env, id, generation) ||
          job;
        return json({ ok: true, job: publicSearchJob(job) }, 200, "no-store");
      }
      if (ctx?.waitUntil) {
        ctx.waitUntil(runSearchJob(env, job).catch((error) => {
          console.warn(JSON.stringify({
            event: "search_poll_kick_failed",
            jobId: id,
            message: error?.message || String(error),
          }));
        }));
        return json({ ok: true, job: publicSearchJob(job) }, 200, "no-store");
      }
      job = await kickSearchJobChunk(env, id, {generation: searchGeneration(job)}) || await readSearchJob(env, id, generation) || job;
    }
    return json({ ok: true, job: publicSearchJob(job) }, 200, "no-store");
  } catch (error) {
    if (error instanceof SearchAttemptChanged) {
      return json({ error: "Search attempt changed.", jobId: id }, 409, "no-store");
    }
    console.warn(JSON.stringify({
      event: "search_job_poll_failed",
      jobId: id,
      message: error?.message || String(error),
    }));
    const publicJob = await readPublicSearchJob(env, id, generation).catch(() => null);
    if (publicJob) return json({ ok: true, job: publicJob, warning: "snapshot" }, 200, "no-store");
    const kvJob = await env.GAMES_CACHE.get(searchJobKey(id), { type: "json" })
      .then((record) => record?.policyVersion === SEARCH_POLICY_VERSION &&
        (!generation || generationMatches(record, generation)) ? publicSearchJob(record) : null)
      .catch(() => null);
    if (kvJob) return json({ ok: true, job: kvJob, warning: "kv-snapshot" }, 200, "no-store");
    return searchStatusUnavailable(id);
  }
}

function searchLeaseStamp(job) {
  return {
    processingToken: job.processingToken || "",
    processingUntil: Number(job.processingUntil || 0),
    updatedAt: Number(job.updatedAt || job.createdAt || 0),
  };
}

function matchesSearchLease(job, expected) {
  if (expected === undefined) return true;
  if (!job || !expected || typeof expected !== "object") return false;
  const current = searchLeaseStamp(job);
  return current.processingToken === expected.processingToken &&
    current.processingUntil === expected.processingUntil && current.updatedAt === expected.updatedAt;
}

async function recoverStaleSearchLease(env, id, job) {
  if (!job || !isActiveSearchStatus(job.status)) return job;
  const processingUntil = Number(job.processingUntil || 0);
  const updatedAt = Number(job.updatedAt || job.createdAt || 0);
  if (processingUntil > Date.now()) return job;
  if (updatedAt && Date.now() - updatedAt < SEARCH_STALE_LEASE_MS) return job;
  return updateSearchJob(env, id, {
    processingUntil: 0,
    processingToken: "",
    progress: "Resuming interrupted search.",
  }, searchGeneration(job), searchLeaseStamp(job));
}

async function kickSearchJobChunk(env, id, options = {}) {
  const job = await readSearchJob(env, id, options.generation);
  if (!job || (Object.hasOwn(options, "generation") && !generationMatches(job, options.generation))) return null;
  if (!isActiveSearchStatus(job.status)) return job;
  const cachedShorterCheck = Boolean(job.refreshCached && job.chain?.found);
  const next = await runSearchJobChunk(env, id, {
    expansionBudget: cachedShorterCheck ? CACHED_SHORTER_CHECK_CHUNK_EXPANSIONS : SEARCH_CHUNK_EXPANSIONS,
    timeBudgetMs: Number(options.timeBudgetMs) || (cachedShorterCheck ? CACHED_SHORTER_CHECK_TIME_MS : SEARCH_CHUNK_TIME_MS),
    concurrency: cachedShorterCheck ? CACHED_SHORTER_CHECK_CONCURRENCY : SEARCH_EXPANSION_CONCURRENCY,
    generation: searchGeneration(job),
  });
  return next && generationMatches(next, job.generation) ? next : null;
}

async function readSearchJobAtLeast(env, id, minExpanded, minCached, generation) {
  let best = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const job = await readSearchJob(env, id, generation);
    if (job && (!best || Number(job.stats?.expanded || 0) > Number(best.stats?.expanded || 0))) best = job;
    if (!isStaleForClient(job, minExpanded, minCached)) return job;
    await Promise.resolve();
  }
  return best;
}

function isStaleForClient(job, minExpanded, minCached) {
  if (!job || !isActiveSearchStatus(job.status)) return false;
  const stats = job.stats || {};
  return Number(stats.expanded || 0) < minExpanded || Number(stats.cached || 0) < minCached;
}

async function runSearchJob(env, queuedJob) {
  const deadline = Date.now() + SEARCH_BACKGROUND_TIME_MS;
  const generation = searchGeneration(queuedJob);
  let job = await readSearchJob(env, queuedJob.id);
  while (job && generationMatches(job, generation) && isActiveSearchStatus(job.status) && Date.now() < deadline) {
    const cachedShorterCheck = Boolean(job.refreshCached && job.chain?.found);
    const nextJob = await runSearchJobChunk(env, queuedJob.id, {
      expansionBudget: cachedShorterCheck ? CACHED_SHORTER_CHECK_CHUNK_EXPANSIONS : SEARCH_CHUNK_EXPANSIONS,
      timeBudgetMs: cachedShorterCheck ? CACHED_SHORTER_CHECK_TIME_MS : SEARCH_CHUNK_TIME_MS,
      concurrency: cachedShorterCheck ? CACHED_SHORTER_CHECK_CONCURRENCY : SEARCH_EXPANSION_CONCURRENCY,
      invocationDeadline: deadline,
      generation,
    });
    if (!nextJob || Number(nextJob.processingUntil || 0) > Date.now()) break;
    job = nextJob;
  }
}

async function refreshCachedPairInBackground(env, cachedJob) {
  if (cachedJob?.policyVersion === SEARCH_POLICY_VERSION) return null;
  const shaped = searchJobShape(cachedJob);
  if (!shaped?.chain?.found || !shouldRunShorterBfs(shaped)) return;
  const search = initialSearchState(shaped.start, shaped.target);
  search.profileChecked = true;
  search.fastLaneChecked = true;
  const refreshJob = searchJobShape({
    ...shaped,
    generation: undefined,
    runControl: undefined,
    id: cleanAnalyticsId(`refresh-${shaped.id}`) || crypto.randomUUID(),
    status: "running",
    progress: "Checking cached graph for a shorter route.",
    stats: { fetched: 0, requests: 0, cached: 0, expanded: 0 },
    search,
    refreshCached: true,
    processingUntil: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  if (!refreshJob) return;
  await writeSearchJob(env, refreshJob);
  let job = refreshJob;
  while (job && isActiveSearchStatus(job.status) && Number(job.stats?.expanded || 0) < CACHED_SHORTER_CHECK_EXPANSIONS) {
    job = await runSearchJobChunk(env, refreshJob.id, {
      expansionBudget: CACHED_SHORTER_CHECK_CHUNK_EXPANSIONS,
      timeBudgetMs: CACHED_SHORTER_CHECK_TIME_MS,
      concurrency: CACHED_SHORTER_CHECK_CONCURRENCY,
    }) || await readSearchJob(env, refreshJob.id);
  }
}

async function runSearchJobChunk(env, id, options = {}) {
  const expansionBudget = Math.max(1, Math.min(SEARCH_CHUNK_EXPANSIONS, Number(options.expansionBudget) || SEARCH_CHUNK_EXPANSIONS));
  const timeBudgetMs = Math.max(1000, Math.min(SEARCH_CHUNK_TIME_MS, Number(options.timeBudgetMs) || SEARCH_CHUNK_TIME_MS));
  const ownerToken = cleanAnalyticsId(options.ownerToken) || crypto.randomUUID();
  let job = await readSearchJob(env, id);
  if (!job) return null;
  const generation = searchGeneration(job);
  if (Object.hasOwn(options, "generation") && generation !== options.generation) return null;
  if (!isActiveSearchStatus(job.status)) return job;
  if (Number(job.processingUntil || 0) > Date.now()) return job;
  job = await claimSearchJob(env, id, ownerToken, SEARCH_LEASE_MS, generation);
  if (!job || job.processingToken !== ownerToken) return job;

  const startedAt = job.startedAt || Date.now();
  const stats = job.searchInitialized
    ? { ...(job.stats || {}) }
    : { fetched: 0, requests: 0, cached: 0, expanded: 0 };
  const search = searchStateShape(job.search, job.start, job.target);
  const progress = async (message, patch = {}) => {
    const nextJob = await updateOwnedSearchJob(env, id, ownerToken, {
      status: "running",
      progress: message,
      startedAt,
      processingUntil: Date.now() + SEARCH_LEASE_MS,
      stats: { ...stats },
      search,
      ...patch,
    }, generation);
    if (!nextJob || !isActiveSearchStatus(nextJob.status)) throw new Error("search lease lost");
    job = nextJob;
  };
  const invocationWindowElapsed = () =>
    Number(options.invocationDeadline || 0) > 0 &&
    Date.now() >= Number(options.invocationDeadline);
  const yieldInvocation = (message) => updateOwnedSearchJob(env, id, ownerToken, {
    status: "running",
    progress: message,
    stats,
    search,
    processingUntil: 0,
    processingToken: "",
    startedAt,
  }, generation);

  await progress(job.progress || "Checking players");
  try {
    if (!search.profileChecked) {
      let startProfile;
      let targetProfile;
      try {
        [startProfile, targetProfile] = await withAbortTimeout(
          (signal) => Promise.all([
            readOrFetchProfile(env, job.start, { strict: true, signal }),
            readOrFetchProfile(env, job.target, { strict: true, signal }),
          ]),
          SEARCH_FRESH_EDGE_LOOKUP_TIMEOUT_MS,
        );
      } catch (error) {
        if (error?.name !== "AbortError") throw error;
        return yieldInvocation("Profile lookup timed out; retrying automatically.");
      }
      if (!startProfile || !targetProfile) {
        await completeSearchJob(env, job, {
          status: "not_found",
          outcome: "not_found",
          progress: "One of those players could not be found.",
          missingPlayer: !startProfile ? job.start : job.target,
          stats,
          search,
          processingUntil: 0,
          processingToken: "",
          durationMs: Date.now() - startedAt,
        }, ownerToken);
        return readSearchJob(env, id);
      }
      search.profileChecked = true;
      await progress("Reading full game histories", { players: { ...job.players,
        [job.start]: startProfile, [job.target]: targetProfile } });
      if (invocationWindowElapsed()) {
        return yieldInvocation("Players verified; continuing the search automatically.");
      }
    }

    if (!search.fastLaneChecked) {
      let fastLane;
      try {
        fastLane = await withAbortTimeout(
          (signal) => tryFastLaneConnection(env, job, stats, signal),
          SEARCH_FRESH_EDGE_LOOKUP_TIMEOUT_MS,
        );
      } catch (error) {
        if (error?.name !== "AbortError") throw error;
        return yieldInvocation("Recent-game lookup timed out; retrying automatically.");
      }
      search.fastLaneChecked = true;
      if (fastLane?.notFound) {
        await completeSearchJob(env, job, {
          status: "not_found",
          outcome: "not_found",
          progress: fastLane.progress || "No connection found in this search.",
          stats,
          search,
          processingUntil: 0,
          processingToken: "",
          durationMs: Date.now() - startedAt,
        }, ownerToken);
        return readSearchJob(env, id);
      }
      if (fastLane?.chain) {
        const cachedChain = job.chain?.found ? job.chain : null;
        const fastLaneIsShorter = !cachedChain || chainStepCount(fastLane.chain) < chainStepCount(cachedChain);
        if (!fastLaneIsShorter) {
          if (!shouldRunShorterBfs(job)) {
            await completeSearchJob(env, job, {
              status: "found",
              outcome: "found",
              progress: "Saved connection is still the best route found.",
              chain: cachedChain,
              players: job.players || {},
              stats,
              search,
              processingUntil: 0,
              processingToken: "",
              durationMs: Date.now() - startedAt,
            }, ownerToken);
            return readSearchJob(env, id);
          }
        } else {
          const players = invocationWindowElapsed()
            ? {}
            : await readRouteProfiles(env, fastLane.chain.path, job);
          const targetProfile = players[job.target] || await readCachedProfile(env, job.target) || {};
          const chain = {
            target: job.target,
            display: targetProfile.name || targetProfile.username || job.target,
            found: true,
            length: Math.max(0, fastLane.chain.path.length - 1),
            path: fastLane.chain.path,
            hops: fastLane.chain.hops,
            quality: routeQuality(fastLane.chain, stats, fastLane.source),
          };
          const keepCheckingShorter = shouldKeepCheckingFastLane(fastLane);
          if (keepCheckingShorter) {
            const updated = await updateOwnedSearchJob(env, id, ownerToken, {
              status: "running",
              progress: "Verified a graph route; checking cached proof data for a shorter one.",
              chain,
              players,
              stats,
              search,
              refreshCached: true,
              cachedAt: Date.now(),
              processingUntil: Date.now() + SEARCH_LEASE_MS,
              startedAt,
            }, generation);
            if (!updated) throw new Error("search lease lost");
            job = updated;
          } else {
            await completeSearchJob(env, job, {
              status: "found",
              outcome: "found",
              progress: fastLane.source === "direct-recent-win"
                ? `Found a direct recent win from ${job.start} to ${job.target}.`
                : `Found ${job.start} to ${job.target} through a warmed route.`,
              chain,
              players,
              stats,
              search,
              processingUntil: 0,
              processingToken: "",
              durationMs: Date.now() - startedAt,
            }, ownerToken);
            return readSearchJob(env, id);
          }
        }
      }
      if (job.chain?.found) {
        if (!shouldRunShorterBfs(job)) {
          await completeSearchJob(env, job, {
            status: "found",
            outcome: "found",
            progress: "Saved connection is still the best route found.",
            chain: job.chain,
            players: job.players || {},
            stats,
            search,
            processingUntil: 0,
            processingToken: "",
            durationMs: Date.now() - startedAt,
          }, ownerToken);
          return readSearchJob(env, id);
        }
        await progress("Saved route loaded. Searching wider graph for a shorter route.", { search });
      } else {
        await progress("Fast lanes checked. Searching wider graph.", { search });
      }
      if (invocationWindowElapsed()) {
        return yieldInvocation("Fast lanes checked; continuing the wider search automatically.");
      }
    }

    const beforeAdvanceMarker = searchProgressMarker(search, stats);
    let result = await advanceServerSearch(env, job, search, stats, progress, {
      expansionBudget,
      timeBudgetMs,
      concurrency: Number(options.concurrency) || SEARCH_EXPANSION_CONCURRENCY,
      chunkStartedAt: Date.now(),
    });

    if (result?.status !== "found" && result?.chain?.path?.length && job.policyVersion === SEARCH_POLICY_VERSION &&
        (!job.chain?.found || result.chain.path.length < job.chain.path.length)) {
      job.chain = { target: job.target, display: job.target, found: true,
        length: result.chain.path.length - 1, path: result.chain.path, hops: result.chain.hops };
      await writePairChain(env,job).catch(()=>{});
    }
    if (result?.status === "running") {
      if (searchProgressMarker(search, stats) === beforeAdvanceMarker) {
        search.stalledChunks = Number(search.stalledChunks || 0) + 1;
        return updateOwnedSearchJob(env, id, ownerToken, {
          status: "running",
          progress: result.progress || "Search paused briefly and will retry the same players.",
          stats,
          search,
          chain: job.chain,
          processingUntil: searchPauseUntil(Math.max(Number(result.pauseMs)||0, Math.min(300000, 1000 * 2 ** Math.min(search.stalledChunks,8)))),
          processingToken: "",
          startedAt,
        }, generation);
      }
      search.stalledChunks = 0;
      if (job.policyVersion !== SEARCH_POLICY_VERSION && job.chain?.found && job.refreshCached && Number(stats.expanded || 0) >= CACHED_SHORTER_CHECK_EXPANSIONS) {
        await completeSearchJob(env, job, {
          status: "found",
          outcome: "found",
          progress: "Saved connection is still the best route found.",
          chain: job.chain,
          players: job.players || {},
          stats,
          search,
          processingUntil: 0,
          processingToken: "",
          durationMs: Date.now() - startedAt,
        }, ownerToken);
        return readSearchJob(env, id);
      }
      return updateOwnedSearchJob(env, id, ownerToken, {
        status: "running",
        progress: result.progress,
        chain: job.chain,
        shortestVerified: false,
        stats,
        search,
        processingUntil: searchPauseUntil(result.pauseMs),
        processingToken: "",
        startedAt,
      }, generation);
    }

    if (result?.status === "timeout") {
      const keepSaved = Boolean(job.chain?.found);
      await completeSearchJob(env, job, {
        status: job.policyVersion === SEARCH_POLICY_VERSION ? "timeout" : keepSaved ? "found" : "timeout",
        outcome: job.policyVersion === SEARCH_POLICY_VERSION ? "timeout" : keepSaved ? "found" : "timeout",
        shortestVerified: false,
        progress: job.policyVersion === SEARCH_POLICY_VERSION
          ? result.progress || "Search limit reached before all shorter paths could be checked."
          : keepSaved
          ? "Saved connection kept; the shorter-route check reached its safety limit."
          : result.progress || "Search reached the automatic limit before proving a connection.",
        chain: keepSaved ? job.chain : null,
        players: keepSaved ? (job.players || {}) : {},
        stats,
        search,
        processingUntil: 0,
        processingToken: "",
        durationMs: Date.now() - startedAt,
      }, ownerToken);
      return readSearchJob(env, id);
    }

    if (job.policyVersion !== SEARCH_POLICY_VERSION && (!result || result.status === "not_found")) {
      // The wider crawl may have populated exactly the edge/fragment cache
      // needed by a fast lane. Reconcile once before declaring failure so an
      // identical retry is not required to discover the route we just primed.
      const reconciled = await tryFastLaneConnection(env, job, stats).catch(() => null);
      if (reconciled?.chain?.path?.length) {
        result = { status: "found", chain: reconciled.chain };
      }
    }

    if (!result || result.status === "not_found") {
      if (job.chain?.found) {
        await completeSearchJob(env, job, {
          status: "found",
          outcome: "found",
          progress: "Saved connection is still the best route found.",
          chain: job.chain,
          players: job.players || {},
          stats,
          search,
          processingUntil: 0,
          processingToken: "",
          durationMs: Date.now() - startedAt,
        }, ownerToken);
        return readSearchJob(env, id);
      }
      await completeSearchJob(env, job, {
        status: "not_found",
        outcome: "not_found",
        progress: result?.progress || "No connection found in this search.",
        stats,
        search,
        processingUntil: 0,
        processingToken: "",
        durationMs: Date.now() - startedAt,
      }, ownerToken);
      return readSearchJob(env, id);
    }

    const chainResult = result.chain;
    if (!chainResult) {
      await completeSearchJob(env, job, {
        status: "not_found",
        outcome: "not_found",
        progress: "No connection found in this search.",
        stats,
        search,
        processingUntil: 0,
        processingToken: "",
        durationMs: Date.now() - startedAt,
      }, ownerToken);
      return readSearchJob(env, id);
    }

    const players = invocationWindowElapsed()
      ? {}
      : await readRouteProfiles(env, chainResult.path, job);
    const targetProfile = players[job.target] || await readCachedProfile(env, job.target) || {};

    const cachedChain = job.chain?.found ? job.chain : null;
    const chain = {
      target: job.target,
      display: targetProfile.name || targetProfile.username || job.target,
      found: true,
      length: Math.max(0, chainResult.path.length - 1),
      path: chainResult.path,
      hops: await enrichHopsFromCache(env, chainResult.hops, archiveLimitForRange(job.range), stats, search.sinceMonth),
    };
    chain.quality = routeQuality(chain, stats, cachedChain ? "shorter-check" : "fresh-search");
    const useCached = cachedChain && chainStepCount(cachedChain) <= chainStepCount(chain);
    const finalChain = useCached ? cachedChain : chain;
    const finalPlayers = useCached ? { ...players, ...(job.players || {}) } : { ...(job.players || {}), ...players };

    await completeSearchJob(env, job, {
      status: "found",
      outcome: "found",
      shortestVerified: Boolean(result.shortestVerified && chainStepCount(finalChain) === chainStepCount(chain)),
      progress: job.policyVersion === SEARCH_POLICY_VERSION
        ? `Found ${job.start} to ${job.target}. ${result.progress || ""}`
        : useCached
        ? "Saved connection is still the best route found."
        : cachedChain
          ? `Found a shorter connection for ${job.start} to ${job.target}.`
          : `Found ${job.start} to ${job.target}.`,
      chain: finalChain,
      players: finalPlayers,
      stats,
      search,
      processingUntil: 0,
      processingToken: "",
      durationMs: Date.now() - startedAt,
    }, ownerToken);
    return readSearchJob(env, id);
  } catch (error) {
    if (error?.message === "search lease lost") return readSearchJob(env, id);
    await failSearchJob(env, id, error, ownerToken, generation);
    return readSearchJob(env, id);
  }
}

function shouldRunShorterBfs(job) {
  if (!job?.refreshCached || !job.chain?.found) return false;
  const savedSteps = chainStepCount(job.chain);
  return Number.isFinite(savedSteps) && savedSteps > 2;
}

const INTERNAL_TWO_HOP = Symbol('job-owned-two-hop-input');
const INTERNAL_ALLOW_PARTIAL_HISTORY = Symbol('job-owned-partial-history');
const INTERNAL_MONTH_HISTORY = Symbol('job-owned-month-history');
const INTERNAL_THREE_HOP = Symbol('job-owned-root-three-hop');

function monthlyWinProofs(username, games, getMonthEdges = null) {
  const proofs = new Map();
  for (const game of games) {
    if (!validSanitizedArchiveGame(game)) return null;
    if (game.timeClass === 'daily') continue;
    const opponent = game.white === username ? game.black : game.black === username ? game.white : '';
    const winner = game.whiteResult === 'win' ? game.white : game.blackResult === 'win' ? game.black : '';
    if (winner !== username) continue;
    if (!opponent || cleanUsername(opponent) !== opponent || opponent === username) return null;
    const matchingGame = directArchiveWinGame([game], username, opponent);
    if (!matchingGame) return null;
    const proof = {from:username,to:opponent,url:matchingGame.url,...proofDetailsFromGame(matchingGame,username,opponent)};
    proofs.set(`${opponent}>${proof.url}`, proof);
  }
  const ordered = [];
  for (const [opponent, urls] of (getMonthEdges ? getMonthEdges() : edgesFromGames(username, games)).beatenByMe) {
    const proof = proofs.get(`${opponent}>${urls[0]}`);
    if (!proof) return null;
    ordered.push(proof);
  }
  return ordered;
}

async function twoHopRequest(env, job, action, payload, signal) {
  if (signal?.aborted) throw abortSignalError(signal);
  const input = {scope:certificateScope(job),token:job.processingToken,...payload,
    ...(job.generation ? {generation: job.generation} : {})};
  let body;
  try {
    const local = env.__SEARCH_JOB_LOCAL;
    if (local?.id === job.id && local.object) body = (await local.object.applyAction(action,input)).body;
    else {
      if (!env.SEARCH_JOBS) return {accepted:false};
      // Await the exact request to settlement. A parent abort cannot detach a
      // native certificate transaction; it is checked again after settlement.
      const response = await env.SEARCH_JOBS.getByName(searchDurableName(job.id)).fetch(`https://search-job/${action}`, {
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input),
      });
      body = response.ok ? await response.json() : {accepted:false};
    }
  } catch { body = {accepted:false}; }
  if (signal?.aborted) throw abortSignalError(signal);
  return body || {accepted:false};
}

// Conservative negative-only supported outcomes; existential graph rules unchanged.
function validNegativeGames(username,games){
 const losses=new Set(['resigned','checkmated','timeout','abandoned','lose']);
 const draws=new Set(['agreed','repetition','stalemate','insufficient','50move','timevsinsufficient']);
 return games.every(g=>{if(!validSanitizedArchiveGame(g)||(g.white!==username&&g.black!==username)||!g.white||!g.black||cleanUsername(g.white)!==g.white||cleanUsername(g.black)!==g.black||g.white===g.black||!['bullet','blitz','rapid','daily'].includes(g.timeClass))return false;
   if(g.timeClass!=='daily'&&!/^https:\/\/www\.chess\.com\/game\/live\/[1-9]\d*$/.test(g.url))return false;
   if(g.whiteResult==='win')return losses.has(g.blackResult);if(g.blackResult==='win')return losses.has(g.whiteResult);
   return draws.has(g.whiteResult)&&draws.has(g.blackResult);
 });
}
// Strict negative input: all decisive games must be supported directed wins.
function monthlyLossProofs(username,games,getMonthEdges) {
 if(!validNegativeGames(username,games))return null;
 for(const game of games){if(game.white!==username&&game.black!==username)return null;const wins=Number(game.whiteResult==='win')+Number(game.blackResult==='win');if(wins>1)return null;if(wins===1&&game.timeClass!=='daily'){const winner=game.whiteResult==='win'?game.white:game.black,loser=winner===game.white?game.black:game.white;if(!directArchiveWinGame([game],winner,loser))return null;}}
 const byURL=new Map();for(const game of games)if(!byURL.has(game.url))byURL.set(game.url,game);
 const proofs=[];for(const [opponent,urls]of getMonthEdges().beatMe){const game=byURL.get(urls[0]);const matched=game&&directArchiveWinGame([game],opponent,username);if(!matched)return null;proofs.push({from:opponent,to:username,url:matched.url,...proofDetailsFromGame(matched,opponent,username)});}return proofs;
}
async function rootBoundIndexesMatch(env,job,authority,signal) {
 if(!rootBoundFresh(authority,job)||!env.GAMES_CACHE)return false;
 const results=await Promise.all([job.start,job.target].map(n=>env.GAMES_CACHE.get(`archives:fetch:v1:${n}`,{type:'json'}).catch(()=>null)));
 if(signal?.aborted)throw abortSignalError(signal);
 return rootBoundFresh(authority,job)&&results.every((list,i)=>{const m=(i?authority.target:authority.start).manifest,n=i?job.target:job.start;return list?.schema===1&&list.ts===m.indexTs&&Array.isArray(list.archives)&&list.archives.every(u=>validArchiveURL(u,n))&&JSON.stringify([...selectSharedArchives(list.archives,job.search.sinceMonth,Infinity)].reverse())===JSON.stringify(m.selected);});
}
async function twoHopHooks(env, job, username, signal) {
  if (!eligibleCertificateJob(job) || (!env.SEARCH_JOBS && env.__SEARCH_JOB_LOCAL?.id !== job.id)) return null;
  if (username === job.start) {
    const collector = startCertificateCollector(job,monthlyWinProofs,games=>games.every(validSanitizedArchiveGame));
    let strictScan=null,strictInvalid=false;
    return {begin:(list,selected)=>{collector.begin(list,selected);strictScan={version:1,scope:certificateScope(job),month:new Date().toISOString().slice(0,7).replace('-','/'),indexTs:list.ts,selected:[...selected],months:[]};},month:row=>{
      collector.month(row);if(!strictScan||row.negativeInputValid!==true||!validNegativeGames(job.start,row.games)||row.url!==strictScan.selected[strictScan.months.length])strictInvalid=true;
      if(!strictInvalid)strictScan.months.push({url:row.url,gamesCount:row.games.length,observedAt:row.observedAt,expiresAt:row.expiresAt});
    },finish:async()=>{
      const pkg = await collector.finish();
      if (pkg) {
        const committed = await twoHopRequest(env,job,'twohop-commit',{package:pkg},signal);
        if (committed.accepted) {
          job.search.twoHopInputReady = true;
          if(!strictInvalid&&strictScan?.months.length===strictScan?.selected.length)await twoHopRequest(env,job,'root-three-start-commit',{scan:strictScan,startDigest:await rootBoundDigest(pkg)},signal);
        }
      }
    }};
  }
  if (username !== job.target || job.search.twoHopInputReady !== true) return null;
  const result = await twoHopRequest(env,job,'twohop-read',{},signal);
  if (!result.accepted) return null;
  const certificate = await unpackCertificate(result.package);
  if (!certificate) return null;
  const list = await readArchiveList(env,job.start,{signal});
  const selected = [...selectSharedArchives(list.archives,job.search.sinceMonth,Infinity)].reverse();
  if (JSON.stringify(selected) !== JSON.stringify(certificate.manifest.selected)) return null;
  const winners = new Map(certificate.proofs.map(proof=>[proof.to,proof]));
  const strictStart=await twoHopRequest(env,job,'root-three-start-read',{},signal);
  const negative=strictStart.accepted?createTargetNegativeCollector(job,result.package,strictStart.startScan,monthlyLossProofs,games=>validNegativeGames(job.target,games)):null;
  return {begin:(list,selected)=>negative?.begin(list,selected),finish:async()=>{
    const pkg=await negative?.finish();if(!pkg)return;const authority=await unpackRootBound(result.package,pkg,strictStart.startScan);
    if(authority&&await rootBoundIndexesMatch(env,job,authority,signal))await twoHopRequest(env,job,'root-three-commit',{package:pkg},signal);
  },month:row=>{
    if (signal?.aborted) throw abortSignalError(signal);
    const m = certificate.manifest;
    if (Date.now() >= m.scope.createdAt + SEARCH_JOB_TTL_SECONDS*1000 ||
        Date.now() >= m.indexTs + ARCHIVE_LIST_CACHE_TTL_SECONDS*1000 ||
        new Date().toISOString().slice(0,7).replace('-', '/') !== m.month ||
        m.months.some(item=>item.kind==='historical'&&item.expiresAt<=Date.now())) return;
    // Full target coverage is unnecessary for an existential two-hop witness;
    // complete observed start absence establishes the lower bound, not a frontier.
    const targetProofs = new Map();
    for (const game of row.games) {
      if (!validSanitizedArchiveGame(game) || game.timeClass==='daily') continue;
      const opponent = game.white===job.target ? game.black : game.black===job.target ? game.white : '';
      if (!winners.has(opponent)) continue;
      const proofs = monthlyWinProofs(opponent,[game]);
      if (proofs?.[0]?.to===job.target) targetProofs.set(`${opponent}>${proofs[0].url}`,proofs[0]);
    }
    for (const [opponent,urls] of row.getMonthEdges().beatMe) {
      const second = targetProofs.get(`${opponent}>${urls[0]}`), first = winners.get(opponent);
      if (first && second && opponent!==job.start && opponent!==job.target) {
        throw new TwoHopWitness({path:[job.start,opponent,job.target],hops:[first,second]});
      }
    }
    negative?.month(row);
  }};
}
function createSearchEdgeReader(env, job, stats) {
  const archiveLimit = archiveLimitForRange(job.range);
  const sinceMonth = job.policyVersion === SEARCH_POLICY_VERSION ? job.search?.sinceMonth : null;
  const edgesCache = new Map();
  const primed = new Map();
  let freshRequestsThisChunk = 0;
  let indexValidationsThisChunk = 0;
  let rootAuthorityPromise=null;
  const readRootAuthority=signal=>rootAuthorityPromise??=(async()=>{
    if(job.search?.twoHopInputReady!==true)return null;
    const result=await twoHopRequest(env,job,'root-three-read',{},signal);if(!result.accepted)return null;
    const authority=await unpackRootBound(result.startPackage,result.targetPackage,result.startScan);
    if(!authority||!await rootBoundIndexesMatch(env,job,authority,signal))return null;
    authority.winners=new Map(authority.start.proofs.map(p=>[p.to,p]));authority.predecessors=new Map(authority.target.proofs.map(p=>[p.from,p]));return authority;
  })().catch(error=>{if(signal?.aborted)throw error;return null;});
  const streamThree=async(key,signal)=>{
    if(key===job.start||key===job.target||!eligibleCertificateJob(job))return null;
    const authority=await readRootAuthority(signal);if(!authority)return null;
    const {winners,predecessors}=authority;
    return (games,getMonthEdges)=>{
      if(signal?.aborted)throw abortSignalError(signal);
      if(!rootBoundFresh(authority,job)||!games.every(validSanitizedArchiveGame))return;
      const month=getMonthEdges(),byURL=new Map();for(const game of games)if(!byURL.has(game.url))byURL.set(game.url,game);
      for(const forward of [true,false]){
        if(forward?!winners.has(key):!predecessors.has(key))continue;
        const direction=forward?month.beatenByMe:month.beatMe;
        for(const [opponent,urls]of direction){const a=forward?key:opponent,b=forward?opponent:key;if(!winners.has(a)||!predecessors.has(b)||new Set([job.start,a,b,job.target]).size!==4)continue;
          const game=byURL.get(urls[0]),matched=game&&validNegativeGames(key,[game])&&directArchiveWinGame([game],a,b);if(!matched)continue;
          const middle={from:a,to:b,url:matched.url,...proofDetailsFromGame(matched,a,b)};
          throw new ThreeHopWitness({path:[job.start,a,b,job.target],hops:[winners.get(a),middle,predecessors.get(b)]},authority);
        }
      }
    };
  };
  const read = async (username, signal = null) => {
    const key = username.toLowerCase();
    let incomplete = false;
    const markIncomplete = () => { incomplete = true; job.search.incomplete = true; };
    if (edgesCache.has(key)) return edgesCache.get(key);
    const cachedShorterCheck = Boolean(job.refreshCached && job.chain?.found);
    const routeWasJustVerified = cachedShorterCheck &&
      Date.now() - Number(job.cachedAt || 0) < RECENTLY_VERIFIED_ROUTE_MS;
    const refreshArchiveLimit = cachedShorterCheck
      ? Math.min(2, Number.isFinite(archiveLimit) ? archiveLimit : 2)
      : archiveLimit;
    const mayRefreshKnownRoute = cachedShorterCheck &&
      !routeWasJustVerified &&
      Number(stats.requests || 0) < CACHED_SHORTER_CHECK_REQUESTS &&
      (key === job.start || key === job.target);
    try {
      let edges = null;
      let revalidatedArchiveList=null,indexDigest=null;
      if(job.search?.pagedSearch===true) {
        if(indexValidationsThisChunk>=SEARCH_INDEX_VALIDATIONS_PER_CHUNK)
          return{deferred:true,reason:'chunk-request-limit'};
        indexValidationsThisChunk++;
        revalidatedArchiveList=await readArchiveList(env,key,{signal,minObservedAt:job.search.pagedStartedAt||job.createdAt});
        indexDigest=revalidatedArchiveList.missing?null:await archiveIndexDigest(revalidatedArchiveList,sinceMonth,archiveLimit).catch(()=>null);
      }
      if (mayRefreshKnownRoute) {
        edges = await readOrFetchEdges(env, {
          username: key,
          archiveLimit: refreshArchiveLimit,
          forceFresh: true,
          signal,
        }, stats);
      } else {
        const cached = primed.get(key) || await readCachedExpansionEdges(env, { username: key, archiveLimit, sinceMonth, requireNegativeProof: job.search?.pagedSearch===true, indexDigest }, stats);
        edges = cached.edges;
        if (cached.source === "miss" && !cachedShorterCheck) {
          if (job.policyVersion !== SEARCH_POLICY_VERSION && Number(stats.requests || 0) >= SEARCH_FRESH_EDGE_REQUEST_LIMIT) {
            return { deferred: true, reason: "search-request-limit" };
          }
          if (freshRequestsThisChunk >= SEARCH_FRESH_EDGE_REQUESTS_PER_CHUNK) {
            return { deferred: true, reason: "chunk-request-limit" };
          }
          freshRequestsThisChunk++;
          const nativeRootReady = job.search?.pagedSearch !== true || key === job.start ||
            (job.search?.pagedStartNegativeComplete === true && Number(job.search?.pagedRootExpiresAt)>Date.now());
          const certificateHooks = nativeRootReady ? await twoHopHooks(env,job,key,signal).catch(error=>{
            if (signal?.aborted) throw error;
            return null; // Certificate unavailability never blocks ordinary search.
          }) : null;
          // Root/target need raw games for direct and two-hop certificate hooks.
          // Reuse only interior adjacency; no BFS node completes until fetchGames ends.
          const monthHistory = key !== job.start && key !== job.target && eligibleCertificateJob(job) &&
            (env.SEARCH_JOBS || env.__SEARCH_JOB_LOCAL?.id === job.id)
            ? createMonthHistoryHooks(job,key,(action,payload)=>twoHopRequest(env,job,action,payload,signal),signal) : null;
          const threeHopMonth=await streamThree(key,signal);
          edges = await readOrFetchEdges(env, { username: key, archiveLimit, sinceMonth,
            requireNegativeProof: job.search?.pagedSearch===true,
            indexDigest,revalidatedArchiveList,minIndexObservedAt:job.search.pagedStartedAt||job.createdAt,
            [INTERNAL_THREE_HOP]:threeHopMonth,
            [INTERNAL_MONTH_HISTORY]:monthHistory,
            directTarget: key === job.start ? job.target : null, signal,
            [INTERNAL_TWO_HOP]:certificateHooks,
            [INTERNAL_ALLOW_PARTIAL_HISTORY]: job.policyVersion === SEARCH_POLICY_VERSION ? markIncomplete : null }, stats);
        }
      }
      const outcome = {
        edges: edges || { beatenByMe: new Map(), beatMe: new Map() },
        incomplete,
      };
      edgesCache.set(key, outcome);
      return outcome;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof ThreeHopWitness) return {threeHopWitness:error.chain,rootAuthority:error.authority,incomplete};
      if (error instanceof TwoHopWitness && key === job.target) {
        return {twoHopWitness:error.chain,incomplete,edges:{beatenByMe:new Map(),beatMe:new Map()}};
      }
      if (error instanceof DirectWinFound && key === job.start) {
        const game = error.game;
        const proof = { from: job.start, to: job.target, url: game.url,
          ...proofDetailsFromGame(game, job.start, job.target) };
        return { directProof: proof, incomplete, edges: edgesFromGames(key, [game]) };
      }
      if (isMissingArchivesError(error)) {
        const outcome = { edges: { beatenByMe: new Map(), beatMe: new Map() } };
        edgesCache.set(key, outcome);
        return outcome;
      }
      return {
        deferred: true,
        reason: isRateLimitError(error) ? "rate-limited" : "upstream-error",
        retryAfter: isRateLimitError(error) ? clampRetryAfter(error.retryAfter) : 0,
      };
    }
  };
  const prime = async (nodes) => {
    // New full searches must validate the advertised archive index inside the
    // budgeted reader before a complete cached adjacency can prove absence.
    if(job.search?.pagedSearch===true)return;
    await runThrottled(nodes.map((username) => async () => {
      const key = username.toLowerCase();
      if (edgesCache.has(key) || primed.has(key)) return;
      try {
        const cached = await readCachedExpansionEdges(env, { username: key, archiveLimit, sinceMonth, requireNegativeProof: job.search?.pagedSearch===true }, stats);
        primed.set(key, cached);
        if (cached.source !== "miss") edgesCache.set(key, { edges: cached.edges });
      } catch {
        edgesCache.set(key, { deferred: true, reason: "cache-unavailable" });
      }
    }), CACHED_SHORTER_CHECK_CONCURRENCY);
  };
  const hasCompletePrimed = (nodes) => nodes.every(username => {
    const outcome = edgesCache.get(username.toLowerCase());
    return Boolean(outcome?.edges && !outcome.deferred && !outcome.incomplete && !outcome.edges.truncated);
  });
  return { read, prime, hasCompletePrimed, outcomes: edgesCache };
}

async function advanceServerSearch(env, job, search, stats, progress, options = {}) {
  if (job.policyVersion === SEARCH_POLICY_VERSION && !validSinceMonth(search.sinceMonth)) {
    try {
      search.sinceMonth = await withAbortTimeout(
        (signal) => sharedSinceMonth(env, job.start, job.target, job.range, { signal }),
        SEARCH_FRESH_EDGE_LOOKUP_TIMEOUT_MS,
      );
      await progress("Checking all available game archives for every player.", { search });
    } catch (error) {
      if (error?.name !== "AbortError" && !isRateLimitError(error)) throw error;
      return { status: "running", progress: "History lookup paused; continuing automatically.",
        pauseMs: isRateLimitError(error) ? clampRetryAfter(error.retryAfter) * 1000 : 1000 };
    }
  }
  if ((search.pagedSearchRequested || search.pagedSearch) &&
      (env.SEARCH_JOBS || typeof env.__SEARCH_JOB_LOCAL?.object?.state?.storage?.transaction === 'function') &&
      job.policyVersion === SEARCH_POLICY_VERSION) {
    const paged = await advancePagedServerSearch(env,job,search,stats,progress,options);
    if (paged) return paged;
  }
  // All expanded players use this persisted boundary. Saved route answers and
  // their derived graph indexes never participate in a new search.
  const result = await advanceBidirectionalSearch(env, { ...job, search }, search, stats, progress, options);
  // Provider archives are individually cached, rather than an atomic snapshot.
  // A complete BFS layer gives the best observed route without claiming that
  // every current Chess.com game has already reached its public archive.
  result.shortestVerified = result.status === "found" && result.chain?.path?.length === 2;
  return result;
}

async function advancePagedServerSearch(env,job,search,stats,progress,options={}) {
  const deadline=Date.now()+(Number(options.timeBudgetMs)||SEARCH_CHUNK_TIME_MS);
  const reader=options.edgeReader||createSearchEdgeReader(env,{...job,search},stats);
  const act=(action,payload={})=>twoHopRequest(env,job,action,payload,null);
  let work=await act('full-bfs-load');
  if(!work.accepted) {
    return{status:'running',progress:'Stored search is temporarily unavailable; retrying automatically.',pauseMs:2000};
  }
  if(!search.pagedSearch){search.pagedSearch=true;search.pagedStartedAt=Date.now();search.pagedExpansionBase=Number(stats.expanded||0);}
  const resultOf=work=>{
    search.pagedVersion=Number(work.version||0);
    stats.expanded=Number(search.pagedExpansionBase||0)+Number(work.expanded||0);
    search.incomplete=Boolean(work.incomplete);
    if(work.terminal)return{...work.terminal,chain:work.best||null,nativeFullSearch:true,
      progress:work.terminal.status==='found'?'All shorter breadth-first layers were checked.':'All reachable full-history layers were checked.'};
    return null;
  };
  const commitBudget=Math.max(1,Math.min(SEARCH_CHUNK_EXPANSIONS,Number(options.expansionBudget)||SEARCH_CHUNK_EXPANSIONS));
  for(let commits=0;commits<commitBudget&&Date.now()<deadline;commits++) {
    const done=resultOf(work);if(done)return done;
    if(work.waiting)return{status:'running',chain:work.best||null,progress:'Missing game history is retained for a full retry.',pauseMs:5000};
    if(!work.staged) {
      await reader.prime([work.node]);
      let outcome;
      try{outcome=await withAbortTimeout(signal=>reader.read(work.node,signal),SEARCH_FRESH_EDGE_LOOKUP_TIMEOUT_MS);}
      catch{outcome={deferred:true,reason:'upstream-timeout'};}
      if(work.node===job.start&&outcome.edges) {
        search.pagedStartNegativeComplete=outcome.edges.archiveCoverage?.negativeComplete===true;
        search.pagedRootExpiresAt=Number(outcome.edges.archiveCoverage?.expiresAt||0);
      }
      if(outcome.directProof)return{status:'found',shortestVerified:true,chain:{path:[job.start,job.target],hops:[outcome.directProof]},nativeFullSearch:true};
      if(outcome.twoHopWitness)return{status:'found',shortestVerified:true,chain:outcome.twoHopWitness,nativeFullSearch:true};
      if(outcome.threeHopWitness) {
        const confirmation=await act('root-three-read');
        const authority=confirmation.accepted?await unpackRootBound(confirmation.startPackage,confirmation.targetPackage,confirmation.startScan):null;
        if(authority&&authority.digest===outcome.rootAuthority.digest&&rootBoundFresh(authority,job)&&
          await rootBoundIndexesMatch(env,job,authority,null)&&Date.now()<confirmation.leaseUntil)
          return{status:'found',shortestVerified:true,chain:outcome.threeHopWitness,nativeFullSearch:true};
        outcome={deferred:true,reason:'root-bound-expired'};
      }
      if(outcome.deferred&&outcome.reason==='chunk-request-limit')
        return{status:'running',chain:work.best||null,progress:'Continuing the full search in the next background chunk.',pauseMs:0};
      if(outcome.deferred||!outcome.edges||outcome.edges.truncated) {
        const deferred=await act('full-bfs-defer',{version:work.version,node:work.node});
        if(deferred.accepted)resultOf(deferred);
        return{status:'running',chain:deferred.best||work.best||null,progress:outcome.retryAfter?'Chess.com is throttling requests; full search will resume automatically.':outcome.reason==='upstream-timeout'?'Reading a large game history; saved months will be reused in the next background chunk.':'An archive is unavailable; retaining this player and continuing automatically.',pauseMs:outcome.retryAfter?outcome.retryAfter*1000:1000};
      }
      const map=work.side==='forward'?outcome.edges.beatenByMe:outcome.edges.beatMe;
      const staged=await act('full-bfs-stage',{version:work.version,node:work.node,
        edges:[...map].map(([username,urls])=>[username,urls[0]]),incomplete:Boolean(outcome.incomplete),
        observedAt:outcome.edges.archiveCoverage?.observedAt,expiresAt:outcome.edges.archiveCoverage?.expiresAt});
      if(!staged.accepted)return{status:'running',progress:'Search checkpoint changed; retrying the same work.',pauseMs:1000};
      work={...staged,staged:true};
    }
    const advanced=await act('full-bfs-advance',{version:work.version});
    if(!advanced.accepted)return{status:'running',progress:'Search checkpoint changed; retrying the same work.',pauseMs:1000};
    const doneAfter=resultOf(advanced);if(doneAfter)return doneAfter;
    if(advanced.retry)return{status:'running',chain:advanced.best,progress:'Some archives are unavailable; remaining players and missing histories will be retried.',pauseMs:1000};
    work=await act('full-bfs-load');
    if(!work.accepted)return{status:'running',progress:'Search checkpoint is temporarily unavailable; retrying automatically.',pauseMs:1000};
  }
  resultOf(work);
  return{status:'running',chain:work.best||null,progress:`Full-history search checked ${stats.expanded} players; continuing automatically.`,pauseMs:0};
}

// Scheduling metadata never enters visited maps or completeness certificates.
function interleaveHistoryPending(pending, retries) {
  const retrySet = new Set(retries);
  const upcoming = pending.filter(node => !retrySet.has(node));
  const pendingSet = new Set(pending);
  const retryQueue = retries.filter(node => pendingSet.has(node));
  const out = []; let fresh = 0, retry = 0;
  while (fresh < upcoming.length || retry < retryQueue.length) {
    for (let count = 0; count < 2 && fresh < upcoming.length; count++) out.push(upcoming[fresh++]);
    if (retry < retryQueue.length) out.push(retryQueue[retry++]);
  }
  return out;
}

async function advanceBidirectionalSearch(env, job, search, stats, progress, options = {}) {
  const archiveLimit = archiveLimitForRange(job.range);
  const expansionBudget = Math.max(1, Number(options.expansionBudget) || SEARCH_CHUNK_EXPANSIONS);
  const expansionConcurrency = Math.max(1, Math.min(SEARCH_EXPANSION_CONCURRENCY, Number(options.concurrency) || SEARCH_EXPANSION_CONCURRENCY));
  const chunkStartedAt = Number(options.chunkStartedAt) || Date.now();
  const deadline = chunkStartedAt + (Number(options.timeBudgetMs) || SEARCH_CHUNK_TIME_MS);
  const forwardVisited = visitedObjectToMap(search.forwardVisited);
  const backwardVisited = visitedObjectToMap(search.backwardVisited);
  let processed = 0;
  const pendingAtResume = new Set(search.activeFrontier.slice(search.activeCursor));
  let historyRetries = uniqueUsernameList(search.historyRetryNodes || [], SEARCH_FRONTIER_LIMIT)
    .filter(node => pendingAtResume.has(node));
  search.historyRetryNodes = historyRetries;
  let meeting = cleanUsername(search.bestMeeting);
  let meetingLength = meeting ? cleanNonNegativeNumber(search.bestMeetingLength, SEARCH_MAX_DEPTH * 2 + 2) || Number.POSITIVE_INFINITY : Number.POSITIVE_INFINITY;

  const syncSearch = () => {
    search.forwardVisited = visitedMapToObject(forwardVisited);
    search.backwardVisited = visitedMapToObject(backwardVisited);
    search.bestMeeting = meeting || "";
    search.bestMeetingLength = Number.isFinite(meetingLength) ? meetingLength : 0;
  };
  const totalVisited = () => forwardVisited.size + backwardVisited.size;
  const frontierDepth = (nodes, visited, root, link) => {
    if (!nodes?.length) return null;
    if (visited.get(root)?.[link] !== "") return null;
    let uniform = null;
    for (const node of nodes) {
      let current = node, depth = 0;
      const seen = new Set();
      while (current !== root) {
        if (!current || seen.has(current) || depth >= SEARCH_MAX_DEPTH) return null;
        seen.add(current);
        current = visited.get(current)?.[link];
        depth++;
      }
      if (uniform !== null && uniform !== depth) return null;
      uniform = depth;
    }
    return uniform;
  };
  const meetingCannotImprove = () => {
    if (!meeting) return false;
    if (meetingLength === 1) return true;
    if (search.incomplete) return false;
    const forward = search.activeSide === "forward" ? search.activeFrontier : search.forwardFrontier;
    const backward = search.activeSide === "backward" ? search.activeFrontier : search.backwardFrontier;
    const forwardDepth = frontierDepth(forward, forwardVisited, job.start, "prev");
    const backwardDepth = frontierDepth(backward, backwardVisited, job.target, "next");
    // Every smaller layer is already complete. Any route shorter than this
    // bound would therefore have intersected the two visited sets already.
    return forwardDepth !== null && backwardDepth !== null &&
      meetingLength <= forwardDepth + backwardDepth + 1;
  };
  const considerMeeting = (candidate) => {
    const cleanCandidate = cleanUsername(candidate);
    if (!cleanCandidate) return;
    const chain = reconstructServerPath(cleanCandidate, forwardVisited, backwardVisited);
    const steps = chain?.path?.length ? chain.path.length - 1 : Number.POSITIVE_INFINITY;
    if (steps < meetingLength) {
      meeting = cleanCandidate;
      meetingLength = steps;
    }
  };
  const reader = options.edgeReader || createSearchEdgeReader(env, job, stats);
  const getEdges = reader.read;
  const beginLayer = async () => {
    const forwardCount = search.forwardFrontier.length;
    const backwardCount = search.backwardFrontier.length;
    if (!forwardCount && !backwardCount) return false;
    const expandForward = forwardCount > 0 && (!backwardCount || forwardCount <= backwardCount);
    const side = expandForward ? "forward" : "backward";
    const source = expandForward ? search.forwardFrontier : search.backwardFrontier;
    const selected = uniqueUsernameList(source, SEARCH_FRONTIER_LIMIT);
    if (!selected.length) return false;

    search.historyRetryNodes = historyRetries = [];
    search.activeSide = side;
    search.activeFrontier = selected;
    search.activeCursor = 0;
    search.activeNextFrontier = [];
    if (side === "forward") search.forwardFrontier = [];
    else search.backwardFrontier = [];

    syncSearch();
    await progress(`Step ${search.depth + 1}: checking ${selected.length} players`, { depth: search.depth });
    return true;
  };
  const finishLayer = async () => {
    search.historyRetryNodes = historyRetries = [];
    const next = uniqueUsernameList(search.activeNextFrontier, SEARCH_NEXT_FRONTIER_LIMIT);
    if (search.activeSide === "forward") search.forwardFrontier = next;
    if (search.activeSide === "backward") search.backwardFrontier = next;
    search.activeSide = "";
    search.activeFrontier = [];
    search.activeCursor = 0;
    search.activeNextFrontier = [];
    meeting = null;
    meetingLength = Number.POSITIVE_INFINITY;
    search.depth += 1;
    syncSearch();
    await progress(`Checked ${stats.expanded} players, ${totalVisited()} candidates`, { depth: search.depth });
  };

  while (processed < expansionBudget && Date.now() < deadline) {
    if (!search.activeSide) {
      const startedLayer = await beginLayer();
      if (!startedLayer) {
        syncSearch();
        if (search.incomplete) {
          return {
            status: "timeout",
            progress: "Search reached its safety limit before it could prove there is no connection.",
          };
        }
        return { status: "not_found", progress: "No connection found in this search." };
      }
    }

    if (meetingCannotImprove()) {
      syncSearch();
      return { status: "found", chain: reconstructServerPath(meeting, forwardVisited, backwardVisited) };
    }

    if (search.activeCursor >= search.activeFrontier.length) {
      if (meeting) {
        syncSearch();
        return { status: "found", chain: reconstructServerPath(meeting, forwardVisited, backwardVisited) };
      }
      await finishLayer();
      continue;
    }

    const remainingBudget = Math.min(
      expansionBudget - processed,
      search.activeFrontier.length - search.activeCursor,
    );
    const hasHistoryRetries = job.policyVersion === SEARCH_POLICY_VERSION && historyRetries.length > 0;
    // Preserve the original wide cache-only priming. Confirmed complete hits
    // consume no fresh-history slots and can keep their original wide batch.
    const batchSize = Math.max(1, Math.min(job.policyVersion === SEARCH_POLICY_VERSION ? CACHED_SHORTER_CHECK_CONCURRENCY : expansionConcurrency, remainingBudget));
    const batchStart = search.activeCursor;
    let batch = search.activeFrontier.slice(batchStart, batchStart + batchSize).filter(Boolean);
    if (!batch.length) continue;

    if (job.policyVersion === SEARCH_POLICY_VERSION) await reader.prime(batch);
    if (hasHistoryRetries && !(typeof reader.hasCompletePrimed === "function" && reader.hasCompletePrimed(batch))) {
      // An unconfirmed/missing/deferred item keeps the reserved first three.
      // The other primed records stay owned by this reader for later iterations;
      // no provider request has been started speculatively for them.
      batch = batch.slice(0, SEARCH_FRESH_EDGE_REQUESTS_PER_CHUNK);
    }
    const edgeBatch = await runThrottled(batch.map((node) => async () => {
      try {
        return {
          node,
          ...(await withAbortTimeout(
            (signal) => getEdges(node, signal),
            SEARCH_FRESH_EDGE_LOOKUP_TIMEOUT_MS,
          )),
        };
      } catch {
        return { node, deferred: true, reason: "upstream-timeout" };
      }
    }), expansionConcurrency);

    const deferred = [];
    for (const item of edgeBatch) {
      if (item?.incomplete) search.incomplete = true;
      if (item?.deferred) {
        deferred.push(item);
        continue;
      }
      if(item?.threeHopWitness){
        const confirmation=await twoHopRequest(env,job,'root-three-read',{},null);
        const confirmed=confirmation.accepted?await unpackRootBound(confirmation.startPackage,confirmation.targetPackage,confirmation.startScan):null;
        if(confirmed&&confirmed.digest===item.rootAuthority.digest&&rootBoundFresh(confirmed,job)&&await rootBoundIndexesMatch(env,job,confirmed,null)&&Date.now()<confirmation.leaseUntil){
          const chain=meeting&&meetingLength<=3?reconstructServerPath(meeting,forwardVisited,backwardVisited):item.threeHopWitness;
          syncSearch();return{status:'found',chain};
        }
        deferred.push({node:item.node,deferred:true,reason:'root-bound-expired'});continue;
      }
      if (!item?.node || !item.edges) continue;
      stats.expanded++;
      processed++;
      const node = item.node;
      const edges = item.edges;
      if (item.twoHopWitness && node === job.target) {
        syncSearch();
        return {status:'found',chain:item.twoHopWitness};
      }
      if (item.directProof && node === job.start && item.directProof.to === job.target) {
        syncSearch();
        return { status: "found", chain: { path: [job.start, job.target], hops: [item.directProof] } };
      }
      if (search.activeSide === "forward") {
        for (const [opponent, urls] of edges.beatenByMe) {
          if (forwardVisited.has(opponent)) continue;
          if (backwardVisited.has(opponent)) {
            forwardVisited.set(opponent, { prev: node, hopUrl: urls[0] });
            considerMeeting(opponent);
            continue;
          }
          if (forwardVisited.size < SEARCH_VISITED_LIMIT && search.activeNextFrontier.length < SEARCH_NEXT_FRONTIER_LIMIT) {
            forwardVisited.set(opponent, { prev: node, hopUrl: urls[0] });
            search.activeNextFrontier.push(opponent);
          } else {
            search.incomplete = true;
          }
        }
      } else {
        for (const [opponent, urls] of edges.beatMe) {
          if (backwardVisited.has(opponent)) continue;
          if (forwardVisited.has(opponent)) {
            backwardVisited.set(opponent, { next: node, hopUrl: urls[0] });
            considerMeeting(opponent);
            continue;
          }
          if (backwardVisited.size < SEARCH_VISITED_LIMIT && search.activeNextFrontier.length < SEARCH_NEXT_FRONTIER_LIMIT) {
            backwardVisited.set(opponent, { next: node, hopUrl: urls[0] });
            search.activeNextFrontier.push(opponent);
          } else {
            search.incomplete = true;
          }
        }
      }
    }

    if (deferred.length) {
      const prefix = search.activeFrontier.slice(0, batchStart);
      const tail = search.activeFrontier.slice(batchStart + batch.length);
      const pending = [...deferred.map(item => item.node).filter(Boolean), ...tail];
      if (job.policyVersion === SEARCH_POLICY_VERSION) {
        const pendingSet = new Set(pending);
        const failed = deferred.filter(item => item.reason === "upstream-timeout" || item.reason === "upstream-error")
          .map(item => item.node).filter(Boolean);
        const failedSet = new Set(failed);
        // Failed attempts go behind earlier unattempted retries, while each
        // queue retains its relative order. Rate/cache/budget-only deferrals
        // are not misclassified as completed provider attempts.
        historyRetries = [...historyRetries.filter(node => pendingSet.has(node) && !failedSet.has(node)), ...failed];
        search.historyRetryNodes = historyRetries;
        const globallyPaused = deferred.some(item => item.reason === "rate-limited");
        search.activeFrontier = [...prefix, ...(globallyPaused ? pending : interleaveHistoryPending(pending, historyRetries))];
      } else search.activeFrontier = [...prefix, ...pending];
      search.activeCursor = batchStart;
      syncSearch();
      if (meetingCannotImprove()) {
        return { status: "found", chain: reconstructServerPath(meeting, forwardVisited, backwardVisited) };
      }
      if (deferred.some((item) => item.reason === "search-request-limit")) {
        return {
          status: "timeout",
          chain: meeting ? reconstructServerPath(meeting, forwardVisited, backwardVisited) : null,
          progress: "Search reached its Chess.com request budget before proving a connection.",
        };
      }
      const retryAfter = deferred.reduce(
        (max, item) => Math.max(max, Number(item.retryAfter || 0)),
        0,
      );
      const localChunkBudget = deferred.every((item) => item.reason === "chunk-request-limit");
      return {
        status: "running",
        chain: meeting ? reconstructServerPath(meeting, forwardVisited, backwardVisited) : null,
        progress: localChunkBudget
          ? `Processed ${stats.requests} player histories; continuing immediately.`
          : retryAfter
            ? "Chess.com is throttling requests. Search will resume automatically."
            : "A Chess.com request failed; retrying the same players shortly.",
        pauseMs: localChunkBudget ? 0 : retryAfter ? retryAfter * 1000 : 1000,
      };
    }

    historyRetries = historyRetries.filter(node => !batch.includes(node));
    search.historyRetryNodes = historyRetries;
    search.activeCursor = batchStart + batch.length;
    if (meeting && (meetingCannotImprove() || search.activeCursor >= search.activeFrontier.length)) {
      syncSearch();
      return { status: "found", chain: reconstructServerPath(meeting, forwardVisited, backwardVisited) };
    }

    if (search.activeCursor >= search.activeFrontier.length) {
      await finishLayer();
    }
  }

  syncSearch();
  return {
    status: "running",
    progress: search.activeSide
      ? `Step ${search.depth + 1}: checking ${search.activeFrontier.length} players`
      : `Checked ${stats.expanded} players, ${totalVisited()} candidates`,
  };
}

function searchPauseUntil(pauseMs, now = Date.now()) {
  const boundedPauseMs = Math.min(5 * 60 * 1000, Math.max(0, Number(pauseMs) || 0));
  return boundedPauseMs > 0 ? now + boundedPauseMs : 0;
}

async function completeSearchJob(env, job, patch, ownerToken = "") {
  const preparedPatch = { ...patch };
  if (preparedPatch.chain?.found) {
    preparedPatch.chain = {
      ...preparedPatch.chain,
      quality: preparedPatch.chain.quality || routeQuality(preparedPatch.chain, preparedPatch.stats || job.stats, "fresh-search"),
    };
  }
  const update = {
    ...preparedPatch,
    updatedAt: Date.now(),
  };
  const next = ownerToken
    ? await updateOwnedSearchJob(env, job.id, ownerToken, update, searchGeneration(job))
    : await updateSearchJob(env, job.id, update, searchGeneration(job));
  if (!next) return;
  const completed = next;
  if (completed?.status === "found" && completed.chain?.found) {
    await writePairChain(env, completed);
    await writeFastLaneFragments(env, completed);
  }
  const event = searchJobAnalyticsEvent(completed);
  if (event) await saveAnalyticsEvent(env, event, { skipRoutePromotion: completed?.policyVersion === SEARCH_POLICY_VERSION });
}

async function failSearchJob(env, id, error, ownerToken, generation) {
  const retryable = isRateLimitError(error) || error instanceof UpstreamHTTPError ||
    error?.name === 'AbortError' || error?.name === 'TypeError';
  const patch = {
    status: retryable ? "running" : "failed",
    outcome: retryable ? "started" : "error",
    progress: retryable
      ? "An upstream request paused; the saved full search will retry automatically."
      : "Search failed before it could finish.",
    error: error?.message || String(error),
    processingUntil: retryable ? searchPauseUntil(isRateLimitError(error) ? clampRetryAfter(error.retryAfter)*1000 : 5000) : 0,
    processingToken: "",
    updatedAt: Date.now(),
  };
  const job = ownerToken
    ? await updateOwnedSearchJob(env, id, ownerToken, patch, generation)
    : await updateSearchJob(env, id, patch, generation);
  if (ownerToken && !job) return;
  const event = searchJobAnalyticsEvent(job);
  if (event) await saveAnalyticsEvent(env, event, { skipRoutePromotion: job?.policyVersion === SEARCH_POLICY_VERSION });
  console.warn(JSON.stringify({
    event: "search_job_failed",
    id,
    message: error?.message || String(error),
  }));
}

async function findServerChain(env, start, target, range, stats, progress) {
  const archiveLimit = archiveLimitForRange(range);
  const forwardVisited = new Map([[start, { prev: null, hopUrl: null }]]);
  const backwardVisited = new Map([[target, { next: null, hopUrl: null }]]);
  const forwardFrontier = [start];
  const backwardFrontier = [target];
  const edgesCache = new Map();

  const totalVisited = () => forwardVisited.size + backwardVisited.size;
  const getEdges = async (username) => {
    const key = username.toLowerCase();
    if (edgesCache.has(key)) return edgesCache.get(key);
    const edges = await readOrFetchEdges(env, { username: key, archiveLimit }, stats);
    edgesCache.set(key, edges);
    return edges;
  };

  for (let depth = 0; depth < SEARCH_MAX_DEPTH; depth++) {
    const expandForward = forwardFrontier.length <= backwardFrontier.length;
    const frontier = expandForward ? forwardFrontier : backwardFrontier;
    if (!frontier.length) break;

    const selectedFrontier = frontier.slice(0, SEARCH_FRONTIER_LIMIT);
    await progress(`Step ${depth + 1}: checking ${selectedFrontier.length} players`, { depth });

    let meeting = null;
    let cursor = 0;
    const nextFrontier = [];
    const expandOne = async () => {
      while (!meeting && cursor < selectedFrontier.length && stats.expanded < SEARCH_MAX_EXPANSIONS) {
        const node = selectedFrontier[cursor++];
        stats.expanded++;
        const edges = await getEdges(node);
        if (expandForward) {
          for (const [opponent, urls] of edges.beatenByMe) {
            if (forwardVisited.has(opponent)) continue;
            forwardVisited.set(opponent, { prev: node, hopUrl: urls[0] });
            if (backwardVisited.has(opponent)) {
              meeting = { node: opponent };
              return;
            }
            nextFrontier.push(opponent);
          }
        } else {
          for (const [opponent, urls] of edges.beatMe) {
            if (backwardVisited.has(opponent)) continue;
            backwardVisited.set(opponent, { next: node, hopUrl: urls[0] });
            if (forwardVisited.has(opponent)) {
              meeting = { node: opponent };
              return;
            }
            nextFrontier.push(opponent);
          }
        }
      }
    };

    await Promise.all(Array.from({ length: ARCHIVE_CONCURRENCY }, expandOne));
    await progress(`Checked ${stats.expanded} players, ${totalVisited()} candidates`);
    if (meeting) return reconstructServerPath(meeting.node, forwardVisited, backwardVisited);
    if (stats.expanded >= SEARCH_MAX_EXPANSIONS) break;

    if (expandForward) {
      forwardFrontier.length = 0;
      for (const node of nextFrontier) forwardFrontier.push(node);
    } else {
      backwardFrontier.length = 0;
      for (const node of nextFrontier) backwardFrontier.push(node);
    }
  }

  return null;
}

function reconstructServerPath(mid, forwardVisited, backwardVisited) {
  const hops = [];
  let current = mid;
  let guard = 0;
  while (forwardVisited.get(current)?.prev && guard++ < 10000) {
    const info = forwardVisited.get(current);
    hops.unshift({ from: info.prev, to: current, url: info.hopUrl });
    current = info.prev;
  }
  current = mid;
  guard = 0;
  while (backwardVisited.get(current)?.next && guard++ < 10000) {
    const info = backwardVisited.get(current);
    hops.push({ from: current, to: info.next, url: info.hopUrl });
    current = info.next;
  }
  const path = hops.length ? [hops[0].from, ...hops.map((hop) => hop.to)] : [];
  return path.length >= 2 ? { path, hops } : null;
}

async function tryFastLaneConnection(env, job, stats, signal = null) {
  if (signal?.aborted) throw abortSignalError(signal);
  const startGames = await readOrFetchGames(env, {
    username: job.start,
    archiveLimit: archiveLimitForRange(job.range),
    signal,
  }, stats).catch(() => []);
  if (signal?.aborted) throw abortSignalError(signal);
  const edges = edgesFromGames(job.start, startGames);
  const directUrls = edges.beatenByMe.get(job.target);
  if (directUrls?.length) {
    const hops = await enrichHopsFromGames([
      { from: job.start, to: job.target, url: directUrls[0] },
    ], startGames);
    return {
      source: "direct-recent-win",
      chain: { path: [job.start, job.target], hops },
    };
  }

  return null;
}

async function readRouteProfiles(env, usernames, job) {
  if (job.policyVersion !== SEARCH_POLICY_VERSION) {
    return readProfilesWithin(env, usernames, SEARCH_FRESH_EDGE_LOOKUP_TIMEOUT_MS);
  }
  const players = { ...(job.players || {}) };
  await runThrottled([...new Set(usernames || [])].map((username) => async () => {
    const profile = await readCachedProfile(env, username).catch(() => null);
    if (profile) players[username] = profile;
  }), CACHED_SHORTER_CHECK_CONCURRENCY);
  return players;
}

async function readProfilesWithin(env, usernames, timeoutMs) {
  const players = {};
  try {
    await withAbortTimeout(
      (signal) => runThrottled(
        [...new Set((usernames || []).map(cleanUsername).filter(Boolean))].map(
          (username) => async () => {
            const profile = await readOrFetchProfile(env, username, { signal });
            if (profile) players[username] = profile;
          },
        ),
        3,
      ),
      timeoutMs,
    );
  } catch (error) {
    if (error?.name !== "AbortError") throw error;
  }
  return players;
}

function shouldKeepCheckingFastLane(fastLane) {
  return fastLane?.source === "verified-graph-hint" &&
    chainStepCount(fastLane.chain) > 2;
}

async function tryVerifiedGraphRouteHint(env, {
  job,
  stats,
  startEdges,
  startGames,
  savedStepLimit,
  signal = null,
}) {
  const hinted = await tryGraphIndexBridgeFromStart(env, {
    start: job.start,
    target: job.target,
    range: job.range,
    startEdges,
    startGames,
    savedStepLimit,
  });
  const path = Array.isArray(hinted?.chain?.path)
    ? hinted.chain.path.map(cleanUsername).filter(Boolean)
    : [];
  if (
    path.length < 3 ||
    path[0] !== job.start ||
    path[path.length - 1] !== job.target ||
    new Set(path).size !== path.length ||
    path.length - 1 >= savedStepLimit
  ) {
    return null;
  }
  const hops = await verifyPathHops(
    env,
    path,
    archiveLimitForRange(job.range),
    stats,
    {
      allowDeep: job.range === "all",
      exactProofOnly: true,
      proofHops: hinted.chain.hops,
      signal,
    },
  );
  if (hops?.length !== path.length - 1) return null;
  return {
    source: "verified-graph-hint",
    chain: { path, hops },
  };
}

async function tryCachedRouteLanes(env, job, stats, savedStepLimit) {
  const results = await Promise.allSettled([
    readExactAnalyticsPair(env, job.start, job.target, job.range),
    readStartLanePair(env, job.start, job.target, job.range),
    readCachedFastLanePair(env, job.start, job.target, job.range),
    readGraphIndexPair(env, job.start, job.target, job.range),
    readCachedBfsPair(env, job.start, job.target, job.range),
  ]);
  const best = bestPairChain(results
    .filter((result) => result.status === "fulfilled")
    .map((result) => result.value));
  if (!best?.chain?.found || chainStepCount(best.chain) >= savedStepLimit) return null;
  stats.cached = Number(stats.cached || 0) + 2;
  return {
    source: best.chain.quality?.source || "cached-route",
    chain: {
      path: best.chain.path,
      hops: best.chain.hops,
    },
  };
}

async function tryPrimedGraphIndexPair(env, job, stats, savedStepLimit) {
  // The global graph intentionally has no time-range dimension. It is safe
  // only for an all-history query; narrower searches must use range-keyed
  // games, edges, pairs, and lane fragments.
  if (job.range !== "all") return null;
  const archiveLimit = Math.min(6, archiveLimitForRange(job.range) || 6);
  const startGames = await readOrFetchGames(env, { username: job.start, archiveLimit }, stats).catch(() => null);
  const startEdges = startGames ? edgesFromGames(job.start, startGames) : null;
  if (startEdges) {
    await putEdgesCache(env.GAMES_CACHE, cacheKeyFromParsed({ username: job.start, archiveLimit }), { username: job.start, archiveLimit }, startEdges, startGames[CACHED_GAMES_OBSERVED_AT])
      .catch(() => {});
  }
  if (startEdges && edgeMapSize(startEdges.beatenByMe) === 0) {
    await writeStartNoWins(env, job.start, job.range).catch(() => {});
    return {
      notFound: true,
      progress: `${job.start} has no recent wins to trace from.`,
    };
  }
  await readOrFetchEdges(env, { username: job.target, archiveLimit }, stats).catch(() => null);
  const graphBridge = await tryGraphIndexBridgeFromStart(env, {
    start: job.start,
    target: job.target,
    range: job.range,
    startEdges,
    startGames: startGames || [],
    savedStepLimit,
  });
  if (graphBridge) {
    stats.cached = Number(stats.cached || 0) + 2;
    return graphBridge;
  }
  const pair = await readGraphIndexPair(env, job.start, job.target, job.range);
  if (!pair?.chain?.found || chainStepCount(pair.chain) >= savedStepLimit) return null;
  return {
    source: "graph-index",
    chain: {
      path: pair.chain.path,
      hops: pair.chain.hops,
    },
  };
}

async function tryGraphIndexBridgeFromStart(env, { start, target, range, startEdges, startGames, savedStepLimit }) {
  const cleanStart = cleanUsername(start);
  const cleanTarget = cleanUsername(target);
  if (!cleanStart || !cleanTarget || !startEdges) return null;

  const directUrls = startEdges.beatenByMe.get(cleanTarget);
  if (directUrls?.length && 1 < savedStepLimit) {
    const hops = await enrichHopsFromGames([
      { from: cleanStart, to: cleanTarget, url: directUrls[0] },
    ], startGames || []);
    return {
      source: "direct-recent-win",
      chain: { path: [cleanStart, cleanTarget], hops },
    };
  }

  const graph = graphIndexShape(await env.GAMES_CACHE.get(GRAPH_INDEX_KEY, { type: "json" }));
  if (!graph.nodes?.[cleanTarget]) return null;
  const reverseTree = graphIndexReverseTree(graph, cleanTarget);
  let best = null;
  let scanned = 0;
  for (const [connector, urls] of startEdges.beatenByMe) {
    if (scanned++ >= GRAPH_BRIDGE_CONNECTOR_LIMIT) break;
    if (connector === cleanStart || connector === cleanTarget) continue;
    const tail = graphIndexPathFromReverseTree(reverseTree, connector, cleanTarget);
    if (!tail?.path?.length) continue;
    const path = [cleanStart, ...tail.path];
    if (new Set(path).size !== path.length) continue;
    const steps = path.length - 1;
    if (steps >= savedStepLimit) continue;
    const firstHop = (await enrichHopsFromGames([
      { from: cleanStart, to: connector, url: urls?.[0] },
    ], startGames || []))[0];
    const hops = cleanHopList([firstHop, ...cleanHopList(tail.hops)]);
    if (hops.length !== steps) continue;
    const candidate = {
      source: "graph-bridge",
      chain: { path, hops },
    };
    if (!best || candidate.chain.path.length < best.chain.path.length) best = candidate;
    if (best && best.chain.path.length <= 3) break;
  }
  return best;
}

function graphIndexReverseTree(graph, target) {
  const nodes = graph?.nodes || {};
  const cleanTarget = cleanUsername(target);
  const tree = new Map();
  if (!cleanTarget || !nodes[cleanTarget]) return tree;
  tree.set(cleanTarget, { next: null, hopUrl: null, depth: 0 });
  let frontier = [cleanTarget];
  for (let depth = 0; depth < SEARCH_MAX_DEPTH && frontier.length; depth++) {
    const nextFrontier = [];
    for (const node of frontier) {
      for (const row of Array.isArray(nodes[node]?.l) ? nodes[node].l : []) {
        const predecessor = cleanUsername(row?.[0]);
        const hopUrl = cleanUrl(row?.[1]);
        if (!predecessor || !hopUrl || tree.has(predecessor)) continue;
        tree.set(predecessor, { next: node, hopUrl, depth: depth + 1 });
        nextFrontier.push(predecessor);
        if (tree.size >= SEARCH_VISITED_LIMIT) break;
      }
      if (tree.size >= SEARCH_VISITED_LIMIT) break;
    }
    frontier = uniqueUsernameList(nextFrontier, SEARCH_NEXT_FRONTIER_LIMIT);
    if (tree.size >= SEARCH_VISITED_LIMIT) break;
  }
  return tree;
}

function graphIndexPathFromReverseTree(tree, start, target) {
  const cleanStart = cleanUsername(start);
  const cleanTarget = cleanUsername(target);
  if (!cleanStart || !cleanTarget || !tree?.has(cleanStart)) return null;
  const path = [cleanStart];
  const hops = [];
  const seen = new Set(path);
  let current = cleanStart;
  while (current !== cleanTarget && hops.length < SEARCH_MAX_DEPTH) {
    const row = tree.get(current);
    const next = cleanUsername(row?.next);
    const url = cleanUrl(row?.hopUrl);
    if (!next || !url || seen.has(next)) return null;
    hops.push({ from: current, to: next, url });
    path.push(next);
    seen.add(next);
    current = next;
  }
  return current === cleanTarget ? { path, hops } : null;
}

function edgeMapSize(map) {
  return map instanceof Map ? map.size : 0;
}

async function tryLeaderboardRouteHint(env, job, stats, signal = null) {
  const entries = normalizeEntries(await env.GAMES_CACHE.get("leaderboard:entries", "json") || []);
  const candidates = entries
    .filter((entry) =>
      entry.start === job.start &&
      entry.target === job.target &&
      entry.range === job.range &&
      entry.path.length >= 2)
    .sort((a, b) => a.steps - b.steps || b.ts - a.ts)
    .slice(0, 3);
  for (const entry of candidates) {
    if (signal?.aborted) throw abortSignalError(signal);
    const verifiedHops = await verifyPathHops(
      env,
      entry.path,
      archiveLimitForRange(job.range),
      stats,
      { proofHops: entry.hops, signal },
    );
    if (verifiedHops?.length === entry.path.length - 1) {
      const chain = {
        target: entry.target,
        display: entry.target,
        found: true,
        length: Math.max(0, entry.path.length - 1),
        path: entry.path,
        hops: verifiedHops,
      };
      await writePairChain(env, {
        id: `hint-${entry.pathKey}`.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80),
        start: entry.start,
        target: entry.target,
        range: job.range,
        status: "found",
        chain,
        players: {},
        stats,
      });
      await writeFastLaneFragments(env, {
        id: `hint-${entry.pathKey}`.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80),
        start: entry.start,
        target: entry.target,
        range: job.range,
        status: "found",
        chain,
        players: {},
        stats,
      });
      return { path: entry.path, hops: verifiedHops };
    }
  }
  return null;
}

async function verifyPathHops(env, path, archiveLimit, stats = null, options = {}) {
  const signal = options.signal || null;
  if (signal?.aborted) throw abortSignalError(signal);
  const cleanPath = Array.isArray(path)
    ? path.map(cleanUsername).filter(Boolean).slice(0, MAX_CHAIN_NODES)
    : [];
  if (cleanPath.length < 2 || new Set(cleanPath).size !== cleanPath.length) return null;
  const exactArchiveLimit = Number.isFinite(archiveLimit) ? archiveLimit : Infinity;
  const limit = Math.min(Number.isFinite(archiveLimit) ? archiveLimit : 12, 12);
  const proofHops = new Map(cleanHopList(options.proofHops)
    .map((hop) => [`${hop.from}>${hop.to}`, hop]));
  const hops = await runThrottled(cleanPath.slice(0, -1).map((from, index) => async () => {
    const to = cleanPath[index + 1];
    try {
      if (signal?.aborted) throw abortSignalError(signal);
      const cachedHop = await findCachedHop(env, from, to, exactArchiveLimit);
      if (cachedHop) return cachedHop;
      const suppliedProof = proofHops.get(`${from}>${to}`);
      if (suppliedProof && String(env.EXACT_GAME_PROOF_ENABLED || "true") !== "false") {
        const verifiedProof = await verifyLiveGameProof(
          env,
          suppliedProof,
          exactArchiveLimit,
          stats,
          signal,
        );
        if (verifiedProof) return verifiedProof;
      }
      if (options.exactProofOnly) return null;
      const games = await readOrFetchGames(
        env,
        { username: from, archiveLimit: limit, signal },
        stats,
      );
      const urls = edgesFromGames(from, games).beatenByMe.get(to);
      if (urls?.length) return (await enrichHopsFromGames([{ from, to, url: urls[0] }], games))[0] || null;
      if (options.allowDeep) return findDeepHop(env, from, to, stats);
      return null;
    } catch (error) {
      if (signal?.aborted) throw abortSignalError(signal);
      return null;
    }
  }), 2);
  return hops.every(Boolean) ? cleanHopList(hops) : null;
}

async function verifyExactSharePath(env, path, proofHops, stats = null) {
  const cleanPath = Array.isArray(path)
    ? path.map(cleanUsername).filter(Boolean).slice(0, MAX_CHAIN_NODES)
    : [];
  if (cleanPath.length < 2 || new Set(cleanPath).size !== cleanPath.length) {
    return { state: "invalid" };
  }
  const proofByPair = new Map(cleanHopList(proofHops)
    .map((hop) => [`${hop.from}>${hop.to}`, hop]));
  const outcomes = await runThrottled(cleanPath.slice(0, -1).map((from, index) => async () => {
    const to = cleanPath[index + 1];
    try {
      const cachedHop = await findCachedHop(env, from, to, Infinity);
      if (cachedHop) return { state: "verified", hop: cachedHop };
      const suppliedProof = proofByPair.get(`${from}>${to}`);
      if (!suppliedProof) return { state: "invalid" };
      if (String(env.EXACT_GAME_PROOF_ENABLED || "true") === "false") {
        return { state: "unavailable" };
      }
      return verifyLiveGameProofOutcome(env, suppliedProof, Infinity, stats);
    } catch {
      return { state: "unavailable" };
    }
  }), 2);
  if (outcomes.some((outcome) => outcome.state === "invalid")) return { state: "invalid" };
  if (outcomes.some((outcome) => outcome.state !== "verified")) return { state: "unavailable" };
  return { state: "verified", hops: cleanHopList(outcomes.map((outcome) => outcome.hop)) };
}

async function verifyLiveGameProof(env, hop, archiveLimit, stats = null, signal = null) {
  const outcome = await verifyLiveGameProofOutcome(env, hop, archiveLimit, stats, signal);
  return outcome.state === "verified" ? outcome.hop : null;
}

async function verifyLiveGameProofOutcome(env, hop, archiveLimit, stats = null, signal = null) {
  if (signal?.aborted) throw abortSignalError(signal);
  const from = cleanUsername(hop?.from);
  const to = cleanUsername(hop?.to);
  const proofUrl = cleanUrl(hop?.url);
  const gameId = liveGameIdFromProofUrl(proofUrl);
  if (!from || !to || from === to || !gameId) return { state: "invalid" };
  if (!env?.GAMES_CACHE) return { state: "unavailable" };

  const cacheKey = `proof:game:v1:${gameId}`;
  let fact = await env.GAMES_CACHE.get(cacheKey, { type: "json", cacheTtl: 60 }).catch(() => null);
  if (!validGameProofFact(fact, gameId)) {
    const fetched = await fetchLiveGameProofFactOutcome(gameId, stats, signal);
    if (fetched.state !== "verified") return fetched;
    fact = fetched.fact;
    await env.GAMES_CACHE.put(cacheKey, JSON.stringify(fact), {
      expirationTtl: GAME_PROOF_CACHE_TTL_SECONDS,
      metadata: { type: "game-proof", gameId },
    }).catch(() => {});
  }

  const fromPlayer = fact.players.find((player) => player.username === from);
  const toPlayer = fact.players.find((player) => player.username === to);
  if (!fromPlayer || !toPlayer || fromPlayer.color === toPlayer.color ||
      fromPlayer.color !== fact.winnerColor) {
    return { state: "invalid" };
  }
  if (!await proofTimestampInArchiveRange(env, from, fact.endTime, archiveLimit, stats, signal)) {
    return { state: "invalid" };
  }
  return {
    state: "verified",
    hop: {
      from,
      to,
      url: `https://www.chess.com/game/live/${gameId}`,
      timeClass: fact.timeClass,
      endTime: fact.endTime,
      result: "win",
      color: fromPlayer.color,
      opening: fact.opening,
    },
  };
}

function liveGameIdFromProofUrl(value) {
  let url;
  try {
    url = new URL(String(value || ""));
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== "www.chess.com" ||
      url.port || url.username || url.password || url.search || url.hash) {
    return null;
  }
  const match = url.pathname.match(/^\/game\/live\/([1-9]\d*)$/);
  if (!match) return null;
  const gameId = Number(match[1]);
  return Number.isSafeInteger(gameId) && gameId > 0 ? gameId : null;
}

async function fetchLiveGameProofFactOutcome(gameId, stats = null, signal = null) {
  const callbackUrl = `https://www.chess.com/callback/live/game/${gameId}`;
  const controller = new AbortController();
  const abortFromParent = () => controller.abort(abortSignalError(signal));
  if (signal?.aborted) throw abortSignalError(signal);
  if (signal) signal.addEventListener("abort", abortFromParent, { once: true });
  const timeout = setTimeout(
    () => controller.abort(abortError("live game proof timed out")),
    Math.min(FETCH_TIMEOUT_MS, 5000),
  );
  let response;
  let text;
  try {
    if (stats) stats.requests = Number(stats.requests || 0) + 1;
    response = await fetch(callbackUrl, {
      headers: {
        "Accept": "application/json",
        "User-Agent": "chess-connections-cache/2.0 (+https://github.com/tetizz/Connections/issues)",
      },
      signal: controller.signal,
      redirect: "manual",
    });
    if (!response.ok || response.status >= 300 && response.status < 400) {
      return { state: "unavailable" };
    }
    text = await readLimitedResponseText(response, GAME_PROOF_MAX_BYTES);
  } catch (error) {
    if (signal?.aborted) throw abortSignalError(signal);
    return { state: "unavailable" };
  } finally {
    clearTimeout(timeout);
    if (signal) signal.removeEventListener("abort", abortFromParent);
  }
  if (text == null) return { state: "unavailable" };

  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return { state: "unavailable" };
  }
  const game = payload?.game;
  if (Number(game?.id) !== gameId || game?.isLiveGame !== true ||
      game?.isFinished !== true || game?.type !== "chess") {
    return { state: "unavailable" };
  }
  const winnerColor = String(game?.colorOfWinner || "").toLowerCase();
  const endTime = cleanProofTimestamp(game?.endTime);
  const nowSeconds = Math.floor(Date.now() / 1000);
  const rawPlayers = [payload?.players?.top, payload?.players?.bottom];
  const players = rawPlayers.map((player) => ({
    username: cleanUsername(player?.username),
    color: String(player?.color || "").toLowerCase(),
    isComputer: player?.isComputer,
  }));
  if (!["white", "black"].includes(winnerColor) || !endTime ||
      endTime > nowSeconds + 24 * 60 * 60 ||
      players.length !== 2 ||
      players.some((player) =>
        !player.username ||
        !["white", "black"].includes(player.color) ||
        player.isComputer !== false) ||
      players[0].username === players[1].username ||
      players[0].color === players[1].color) {
    return { state: "unavailable" };
  }
  const headers = game?.pgnHeaders && typeof game.pgnHeaders === "object" &&
    !Array.isArray(game.pgnHeaders)
    ? game.pgnHeaders
    : null;
  if (!headers) return { state: "unavailable" };
  const white = players.find((player) => player.color === "white");
  const black = players.find((player) => player.color === "black");
  const headerWhite = cleanUsername(headers.White);
  const headerBlack = cleanUsername(headers.Black);
  const headerResult = String(headers.Result || "");
  const expectedResult = winnerColor === "white" ? "1-0" : "0-1";
  if (headerWhite !== white.username ||
      headerBlack !== black.username ||
      headerResult !== expectedResult) {
    return { state: "unavailable" };
  }
  if (stats) stats.fetched = Number(stats.fetched || 0) + 1;
  const typeName = String(game?.typeName || "").toLowerCase();
  const fact = {
    schema: 1,
    gameId,
    endTime,
    winnerColor,
    players,
    timeClass: ["rapid", "blitz", "bullet"].find((type) => typeName.includes(type)) || "",
    opening: String(headers.Opening || headers.ECOUrl || "").slice(0, 90),
  };
  return validGameProofFact(fact, gameId)
    ? { state: "verified", fact }
    : { state: "unavailable" };
}

function validGameProofFact(value, gameId) {
  const players = Array.isArray(value?.players) ? value.players : [];
  return value?.schema === 1 &&
    value.gameId === gameId &&
    cleanProofTimestamp(value.endTime) === value.endTime &&
    value.endTime <= Math.floor(Date.now() / 1000) + 24 * 60 * 60 &&
    ["white", "black"].includes(value.winnerColor) &&
    players.length === 2 &&
    players[0].username !== players[1].username &&
    players[0].color !== players[1].color &&
    players.some((player) => player.color === value.winnerColor) &&
    players.every((player) =>
      cleanUsername(player.username) === player.username &&
      ["white", "black"].includes(player.color) &&
      player.isComputer === false);
}

async function proofTimestampInArchiveRange(
  env,
  username,
  endTime,
  archiveLimit,
  stats = null,
  signal = null,
) {
  if (signal?.aborted) throw abortSignalError(signal);
  if (!Number.isFinite(archiveLimit)) return true;
  const months = Math.max(1, Math.floor(archiveLimit));
  const cacheKey = `archives:v1:${cleanUsername(username)}`;
  let record = await env.GAMES_CACHE.get(cacheKey, { type: "json", cacheTtl: 60 }).catch(() => null);
  if (!record || !Array.isArray(record.months) ||
      Date.now() - Number(record.ts || 0) >= ARCHIVE_LIST_CACHE_TTL_SECONDS * 1000) {
    try {
      if (stats) stats.requests = Number(stats.requests || 0) + 1;
      const data = await fetchJSON(
        `${CHESS_API}${cleanUsername(username)}/games/archives`,
        { signal, cooldownKV: env.GAMES_CACHE },
      );
      const archiveMonths = Array.isArray(data?.archives)
        ? data.archives.map(archiveMonthFromUrl).filter(Boolean)
        : [];
      record = { schema: 1, ts: Date.now(), months: [...new Set(archiveMonths)] };
      if (stats) stats.fetched = Number(stats.fetched || 0) + 1;
      await env.GAMES_CACHE.put(cacheKey, JSON.stringify(record), {
        expirationTtl: GAME_PROOF_CACHE_TTL_SECONDS,
        metadata: { type: "archive-list", username: cleanUsername(username) },
      }).catch(() => {});
    } catch (error) {
      if (signal?.aborted) throw abortSignalError(signal);
      return false;
    }
  }
  const proofDate = new Date(endTime * 1000);
  const proofMonth =
    `${proofDate.getUTCFullYear()}/${String(proofDate.getUTCMonth() + 1).padStart(2, "0")}`;
  return record.months.slice(-months).includes(proofMonth);
}

function archiveMonthFromUrl(value) {
  const match = String(value || "").match(/\/games\/(\d{4})\/(\d{2})\/?$/);
  return match ? `${match[1]}/${match[2]}` : "";
}

async function readLimitedResponseText(response, maxBytes) {
  const declaredLength = Number(response.headers.get("Content-Length") || 0);
  if (declaredLength > maxBytes) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body?.getReader) {
    const text = await response.text();
    return new TextEncoder().encode(text).byteLength <= maxBytes ? text : null;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  }
}

async function verifyPathHopsFromCache(env, path) {
  const cleanPath = Array.isArray(path)
    ? path.map(cleanUsername).filter(Boolean).slice(0, MAX_CHAIN_NODES)
    : [];
  if (cleanPath.length < 2 || new Set(cleanPath).size !== cleanPath.length) return null;
  const hops = await runThrottled(cleanPath.slice(0, -1).map((from, index) => async () => {
    const to = cleanPath[index + 1];
    try {
      return await findCachedHop(env, from, to);
    } catch {
      return null;
    }
  }), 3);
  return hops.every(Boolean) ? cleanHopList(hops) : null;
}

async function findDeepHop(env, from, to, stats = null) {
  for (const username of [from, to]) {
    try {
      const games = await readOrFetchGames(env, { username, archiveLimit: Infinity }, stats);
      const urls = edgesFromGames(from, games).beatenByMe.get(to);
      if (urls?.length) return (await enrichHopsFromGames([{ from, to, url: urls[0] }], games))[0] || null;
    } catch {
      // Keep deep verification opportunistic. A missing/rate-limited archive
      // should not break the search or scheduled warmer.
    }
  }
  return null;
}

async function findCachedHop(env, from, to, archiveLimit = null) {
  const [fromKeys, toKeys] = Number.isFinite(archiveLimit) || archiveLimit === Infinity
    ? [
        [`games:${cacheKeyFromParsed({ username: from, archiveLimit })}`],
        [`games:${cacheKeyFromParsed({ username: to, archiveLimit })}`],
      ]
    : await Promise.all([
        listGameCacheKeys(env, from),
        listGameCacheKeys(env, to),
      ]);
  const keys = [...new Set([...fromKeys, ...toKeys])]
    .sort((a, b) => cacheRangePriority(a) - cacheRangePriority(b));
  for (const key of keys) {
    const record = await env.GAMES_CACHE.get(key, { type: "json", cacheTtl: 60 });
    const games = record?.schema === CACHE_SCHEMA_VERSION && Array.isArray(record?.games)
      ? record.games
      : [];
    const urls = edgesFromGames(from, games).beatenByMe.get(to);
    if (urls?.length) {
      return (await enrichHopsFromGames([{ from, to, url: urls[0] }], games))[0] || null;
    }
  }
  return null;
}

async function listGameCacheKeys(env, username) {
  const listed = await env.GAMES_CACHE.list({ prefix: `games:${username}:`, limit: 20 });
  return (listed.keys || []).map((key) => key.name).filter(Boolean);
}

function cacheRangePriority(key) {
  if (key.endsWith(":recent:12")) return 0;
  if (key.endsWith(":recent:6")) return 1;
  if (key.endsWith(":all")) return 2;
  if (key.endsWith(":recent:2")) return 3;
  return 4;
}

async function enrichHopsFromCache(env, hops, archiveLimit, stats = null, sinceMonth = null) {
  const cleanHops = cleanHopList(hops, Array.isArray(hops)?hops.length:0);
  const byFrom = new Map();
  for (const hop of cleanHops) {
    if (!byFrom.has(hop.from)) byFrom.set(hop.from, []);
    byFrom.get(hop.from).push(hop);
  }
  const enriched = new Map();
  await runThrottled([...byFrom.entries()].map(([username, userHops]) => async () => {
    const games = await readCachedGames(env, {
      username,
      archiveLimit: Math.min(Number.isFinite(archiveLimit) ? archiveLimit : 12, 12),
      sinceMonth,
    }, stats) || [];
    for (const hop of await enrichHopsFromGames(userHops, games)) {
      enriched.set(`${hop.from}>${hop.to}>${hop.url}`, hop);
    }
  }), 2);
  return cleanHops.map((hop) => enriched.get(`${hop.from}>${hop.to}>${hop.url}`) || hop);
}

async function enrichHopsFromGames(hops, games) {
  return cleanHopList(hops, Array.isArray(hops)?hops.length:0).map((hop) => {
    const game = (games || []).find((item) => item.url === hop.url);
    return game ? { ...hop, ...proofDetailsFromGame(game, hop.from, hop.to) } : hop;
  });
}

function proofDetailsFromGame(game, winner, loser) {
  const winnerIsWhite = game.white === winner;
  const loserIsWhite = game.white === loser;
  const color = winnerIsWhite ? "white" : loserIsWhite ? "black" : "";
  return {
    timeClass: String(game.timeClass || "").slice(0, 20),
    endTime: cleanProofTimestamp(game.endTime),
    result: "win",
    color,
    opening: String(game.opening || "").slice(0, 90),
  };
}

function edgesFromGames(username, games) {
  const beatenByMe = new Map();
  const beatMe = new Map();
  // Chess.com archives arrive oldest-first. Prefer recent opponents and proof
  // URLs so bounded search frontiers do not permanently discard a player's
  // newest (and usually most useful) connections.
  const recentFirst = [...(games || [])]
    .reverse()
    .sort((a, b) => Number(b?.endTime || 0) - Number(a?.endTime || 0));
  for (const game of recentFirst) {
    if (game.timeClass === "daily") continue;
    if (game.white === username) {
      if (game.whiteResult === "win" && game.black) pushEdge(beatenByMe, game.black, game.url);
      if (game.blackResult === "win" && game.black) pushEdge(beatMe, game.black, game.url);
    } else if (game.black === username) {
      if (game.blackResult === "win" && game.white) pushEdge(beatenByMe, game.white, game.url);
      if (game.whiteResult === "win" && game.white) pushEdge(beatMe, game.white, game.url);
    }
  }
  return attachArchiveCoverage({ beatenByMe, beatMe }, games?.archiveCoverage);
}

function pushEdge(map, key, url) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(url);
}

async function readOrFetchEdges(env, parsed, stats = null) {
  const key = cacheKeyFromParsed(parsed);
  if (!parsed.forceFresh) {
    const cachedEdges = await readCachedEdges(env, parsed, stats);
    if (cachedEdges && !cachedEdges.truncated) return cachedEdges;
  }
  if (validSinceMonth(parsed.sinceMonth)) {
    const cachedGames = !parsed.forceFresh ? await readCachedGames(env, parsed, stats) : null;
    if (cachedGames) {
      const edges = edgesFromGames(parsed.username, cachedGames);
      await putEdgesCache(env.GAMES_CACHE, key, parsed, edges);
      return edges;
    }
    const edges = { beatenByMe: new Map(), beatMe: new Map() };
    try {
      if (stats) stats.requests++;
      let incomplete = false;
      await fetchGames({ ...parsed, collectGames: false,
        [INTERNAL_ALLOW_PARTIAL_HISTORY]: typeof parsed[INTERNAL_ALLOW_PARTIAL_HISTORY] === 'function' ? () => {
          incomplete = true;
          parsed[INTERNAL_ALLOW_PARTIAL_HISTORY]();
        } : null,
        onGames: (games, getMonthEdges) => {
          const month = getMonthEdges();
          for (const direction of ['beatenByMe', 'beatMe']) {
            for (const [opponent, urls] of month[direction]) {
              if (!edges[direction].has(opponent) && urls[0]) edges[direction].set(opponent, [urls[0]]);
            }
          }
          parsed[INTERNAL_THREE_HOP]?.(games,getMonthEdges);
          parsed.onGames?.(games);
        },
        onCoverage: coverage => { attachArchiveCoverage(edges, coverage); parsed.onCoverage?.(coverage); },
      }, env);
      if (stats) stats.fetched++;
      if (!incomplete) await putEdgesCache(env.GAMES_CACHE, key, parsed, edges);
      return edges;
    } catch (error) {
      if (isRateLimitError(error)) await rememberRateLimit(env.GAMES_CACHE, error.retryAfter, error.retryUntil);
      throw error;
    }
  }
  const games = await readOrFetchGames(env, parsed, stats);
  const edges = edgesFromGames(parsed.username, games);
  await putEdgesCache(env.GAMES_CACHE, key, parsed, edges, games[CACHED_GAMES_OBSERVED_AT]);
  return edges;
}

async function readCachedOrBuildEdges(env, parsed, stats = null) {
  const cachedEdges = await readCachedEdges(env, parsed, stats);
  if (cachedEdges && !cachedEdges.truncated) return cachedEdges;
  const games = await readCachedGames(env, parsed, stats);
  if (!games) return { beatenByMe: new Map(), beatMe: new Map() };
  const edges = edgesFromGames(parsed.username, games);
  await putEdgesCache(env.GAMES_CACHE, cacheKeyFromParsed(parsed), parsed, edges, games[CACHED_GAMES_OBSERVED_AT]);
  return edges;
}

async function readCachedExpansionEdges(env, parsed, stats = null) {
  const cachedEdges = await readCachedEdges(env, parsed, stats);
  if (cachedEdges && !cachedEdges.truncated) {
    return { edges: cachedEdges, source: "edge-cache" };
  }
  const games = await readCachedGames(env, parsed, stats);
  if (!games) return { edges: null, source: "miss" };
  const edges = edgesFromGames(parsed.username, games);
  await putEdgesCache(env.GAMES_CACHE, cacheKeyFromParsed(parsed), parsed, edges, games[CACHED_GAMES_OBSERVED_AT]);
  return { edges, source: "game-cache" };
}

async function readOrFetchGames(env, parsed, stats = null, onStale = null) {
  const key = cacheKeyFromParsed(parsed);
  const kvKey = `games:${key}`;
  const cached = await env.GAMES_CACHE.get(kvKey, { type: "json", cacheTtl: 60 });
  const cachedGames = cached?.schema === CACHE_SCHEMA_VERSION && Array.isArray(cached?.games) &&
    (parsed.sinceMonth == null
      ? Number.isFinite(cached.ts) && cached.ts <= Date.now()
      : sharedCoverageFresh(cached, parsed))
    ? cached.games
    : null;
  const cachedAt = Number.isFinite(cached?.ts) ? cached.ts : 0;
  if (!parsed.forceFresh && cachedGames && Date.now() - cachedAt < TTL_SECONDS * 1000) {
    if (stats) stats.cached++;
    const games = attachArchiveCoverage(cachedGames, cached.coverage);
    return parsed.sinceMonth == null ? attachGameObservation(games, cachedAt) : games;
  }

  const activeLimit = await readRateLimit(env.GAMES_CACHE);
  if (activeLimit && cachedGames && parsed.sinceMonth == null) {
    if (stats) stats.cached++;
    onStale?.();
    return attachGameObservation(cachedGames, cachedAt);
  }

  try {
    // Only unowned fills may share: search counters, cancellation and forced
    // refresh retain their existing request ownership and error accounting.
    if (!parsed.forceFresh && !parsed.signal && stats === null) {
      return await shareColdFill(env.GAMES_CACHE, kvKey, async () => {
        const games = await fetchGames(parsed, env);
        await putGamesCache(env.GAMES_CACHE, kvKey, parsed, games);
        return games;
      }, parsed.metrics);
    }
    if (stats) stats.requests++;
    const games = await fetchGames(parsed, env);
    if (stats) stats.fetched++;
    await putGamesCache(env.GAMES_CACHE, kvKey, parsed, games);
    return games;
  } catch (error) {
    if (isRateLimitError(error)) {
      await rememberRateLimit(env.GAMES_CACHE, error.retryAfter, error.retryUntil);
      if (cachedGames && parsed.sinceMonth == null) {
        if (stats) stats.cached++;
        onStale?.();
        return attachGameObservation(cachedGames, cachedAt);
      }
    }
    throw error;
  }
}

async function readCachedGames(env, parsed, stats = null) {
  const key = cacheKeyFromParsed(parsed);
  const kvKey = `games:${key}`;
  const raw = await env.GAMES_CACHE.get(kvKey, { cacheTtl: 60 });
  if (!raw || raw.length > GAME_CACHE_SEARCH_MAX_BYTES) return null;
  let cached;
  try {
    cached = JSON.parse(raw);
  } catch {
    return null;
  }
  const cachedGames = cached?.schema === CACHE_SCHEMA_VERSION && Array.isArray(cached?.games)
    ? cached.games
    : null;
  if (!cachedGames || (parsed.sinceMonth != null && !sharedCoverageFresh(cached, parsed))) return null;
  if (parsed.sinceMonth == null && (!Number.isFinite(cached.ts) || cached.ts > Date.now()
      || Date.now() - cached.ts >= TTL_SECONDS * 1000)) return null;
  if (stats) stats.cached = Number(stats.cached || 0) + 1;
  const games = attachArchiveCoverage(cachedGames, cached.coverage);
  return parsed.sinceMonth == null ? attachGameObservation(games, cached.ts) : games;
}

function attachGameObservation(games, observedAt) {
  if (Array.isArray(games) && Number.isFinite(observedAt)) {
    Object.defineProperty(games, CACHED_GAMES_OBSERVED_AT, { value: observedAt, configurable: true });
  }
  return games;
}

async function readCachedEdges(env, parsed, stats = null) {
  const key = cacheKeyFromParsed(parsed);
  const raw = await env.GAMES_CACHE.get(edgeCacheKey(key), { cacheTtl: 60 });
  if (!raw || raw.length > EDGE_CACHE_MAX_BYTES) return null;
  let cached;
  try {
    cached = JSON.parse(raw);
  } catch {
    return null;
  }
  const cachedAt = Number.isFinite(cached?.ts) ? cached.ts : 0;
  if (!cached || cached.schema !== CACHE_SCHEMA_VERSION ||
      Date.now() - cachedAt >= TTL_SECONDS * 1000 ||
      (parsed.sinceMonth != null && !sharedCoverageFresh(cached, parsed))) return null;
  const edges = deserializeEdges(cached.edges);
  if (!edges) return null;
  if (stats) stats.cached = Number(stats.cached || 0) + 1;
  return attachArchiveCoverage(edges, cached.coverage);
}

function cacheKeyFromParsed(parsed) {
  if (parsed.sinceMonth != null) return sharedWindowCacheKey(parsed);
  return Number.isFinite(parsed.archiveLimit)
    ? `${parsed.username}:recent:${parsed.archiveLimit}`
    : `${parsed.username}:all`;
}

function edgeCacheKey(key) {
  return `edges:${String(key || "").toLowerCase()}`;
}

function serializeEdges(edges) {
  return {
    truncated:
      (edges?.beatenByMe instanceof Map && edges.beatenByMe.size > SEARCH_EDGE_MAP_LIMIT) ||
      (edges?.beatMe instanceof Map && edges.beatMe.size > SEARCH_EDGE_MAP_LIMIT),
    beatenByMe: serializeEdgeMap(edges?.beatenByMe),
    beatMe: serializeEdgeMap(edges?.beatMe),
  };
}

function serializeEdgeMap(map) {
  return [...(map instanceof Map ? map.entries() : [])]
    .slice(0, SEARCH_EDGE_MAP_LIMIT)
    .map(([username, urls]) => [username, Array.isArray(urls) ? urls.slice(0, 3) : []]);
}

function deserializeEdges(raw) {
  if (!raw || typeof raw !== "object") return null;
  return {
    truncated: Boolean(raw.truncated),
    beatenByMe: deserializeEdgeMap(raw.beatenByMe),
    beatMe: deserializeEdgeMap(raw.beatMe),
  };
}

function deserializeEdgeMap(rows) {
  const map = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const username = cleanUsername(row?.[0]);
    const urls = Array.isArray(row?.[1]) ? row[1].map(cleanUrl).filter(Boolean) : [];
    if (username && urls.length) map.set(username, urls);
    if (map.size >= SEARCH_EDGE_MAP_LIMIT) break;
  }
  return map;
}

function graphIndexShape(raw) {
  const rawNodes = raw?.nodes && typeof raw.nodes === "object" ? raw.nodes : {};
  const nodes = {};
  for (const [rawUsername, rawNode] of Object.entries(rawNodes)) {
    const username = cleanUsername(rawUsername);
    if (!username || !rawNode || typeof rawNode !== "object") continue;
    nodes[username] = {
      w: cleanGraphRows(rawNode.w),
      l: cleanGraphRows(rawNode.l),
      ts: Number.isFinite(rawNode.ts) ? rawNode.ts : 0,
    };
    if (Object.keys(nodes).length >= GRAPH_INDEX_NODE_LIMIT) break;
  }
  return {
    version: 1,
    updatedAt: Number.isFinite(raw?.updatedAt) ? raw.updatedAt : 0,
    nodes,
  };
}

function cleanGraphRows(rows) {
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const username = cleanUsername(row?.[0]);
    const url = cleanUrl(row?.[1]);
    if (!username || !url || seen.has(username)) continue;
    seen.add(username);
    out.push([username, url]);
    if (out.length >= GRAPH_INDEX_EDGE_LIMIT) break;
  }
  return out;
}

function graphRowsFromMap(map) {
  const rows = [];
  for (const [username, urls] of map instanceof Map ? map.entries() : []) {
    const clean = cleanUsername(username);
    const url = cleanUrl(Array.isArray(urls) ? urls[0] : "");
    if (clean && url) rows.push([clean, url]);
    if (rows.length >= GRAPH_INDEX_EDGE_LIMIT) break;
  }
  return rows;
}

function trimGraphIndex(graph) {
  const entries = Object.entries(graph.nodes || {});
  if (entries.length <= GRAPH_INDEX_NODE_LIMIT) return;
  entries
    .sort((a, b) => Number(b[1]?.ts || 0) - Number(a[1]?.ts || 0))
    .slice(GRAPH_INDEX_NODE_LIMIT)
    .forEach(([username]) => {
      delete graph.nodes[username];
    });
}

async function rebuildGraphIndex(env) {
  const [edgeKeys, gameKeys] = await Promise.all([
    listKvKeys(env, "edges:", GRAPH_INDEX_WARM_KEY_SCAN_LIMIT),
    listKvKeys(env, "games:", GRAPH_INDEX_WARM_KEY_SCAN_LIMIT),
  ]);
  const plans = selectGraphCachePlans(edgeKeys, gameKeys);
  const candidates = await runThrottled(plans.map((plan) => async () => {
    for (const candidate of [plan.primary, plan.fallback].filter(Boolean)) {
      const cached = await env.GAMES_CACHE.get(candidate.name, { type: "json", cacheTtl: 60 });
      const cachedTs = Number.isFinite(cached?.ts) ? cached.ts : candidate.ts || Date.now();
      if (candidate.source === "edges") {
        const edges = cached?.schema === CACHE_SCHEMA_VERSION
          ? deserializeEdges(cached?.edges)
          : null;
        if (!edges) continue;
        return {
          username: plan.username,
          w: graphRowsFromMap(edges.beatenByMe),
          l: graphRowsFromMap(edges.beatMe),
          ts: cachedTs,
        };
      }
      const games = cached?.schema === CACHE_SCHEMA_VERSION && Array.isArray(cached?.games)
        ? cached.games
        : null;
      if (!games) continue;
      const edges = edgesFromGames(plan.username, games);
      await putEdgesCache(env.GAMES_CACHE, candidate.cacheName, {
        username: plan.username,
        archiveLimit: archiveLimitFromCacheName(candidate.cacheName),
      }, edges, cachedTs);
      return {
        username: plan.username,
        w: graphRowsFromMap(edges.beatenByMe),
        l: graphRowsFromMap(edges.beatMe),
        ts: cachedTs,
      };
    }
    return null;
  }), 12);
  const nodes = Object.fromEntries(candidates.filter(Boolean).map((candidate) => [
    candidate.username,
    { w: candidate.w, l: candidate.l, ts: candidate.ts },
  ]));
  const graph = graphIndexShape({ version: 1, updatedAt: Date.now(), nodes });
  trimGraphIndex(graph);
  await env.GAMES_CACHE.put(GRAPH_INDEX_KEY, JSON.stringify({
    version: 1,
    updatedAt: Date.now(),
    nodes: graph.nodes,
  }), {
    expirationTtl: KV_RETENTION_SECONDS,
    metadata: { type: "graph-index" },
  });
  return Object.keys(graph.nodes).length;
}

function selectGraphCachePlans(edgeKeys, gameKeys) {
  const byUsername = new Map();
  for (const [source, keys] of [["edges", edgeKeys], ["games", gameKeys]]) {
    for (const key of Array.isArray(keys) ? keys : []) {
      const candidate = graphCacheKeyCandidate(key, source);
      if (!candidate) continue;
      const group = byUsername.get(candidate.username) || [];
      group.push(candidate);
      byUsername.set(candidate.username, group);
    }
  }
  return [...byUsername.entries()]
    .map(([username, candidates]) => {
      candidates.sort(compareGraphCacheCandidates);
      return {
        username,
        primary: candidates[0],
        fallback: candidates.find((candidate) => candidate.source !== candidates[0]?.source) || null,
      };
    })
    .sort((a, b) => {
      const warmPriority = warmTargetPriority(a.username) - warmTargetPriority(b.username);
      if (warmPriority) return warmPriority;
      const fresh = Number(b.primary?.ts || 0) - Number(a.primary?.ts || 0);
      if (fresh) return fresh;
      return graphUsernameOrder(a.username) - graphUsernameOrder(b.username);
    })
    .slice(0, GRAPH_INDEX_NODE_LIMIT);
}

function graphCacheKeyCandidate(key, source) {
  const name = String(key?.name || "");
  const expectedPrefix = `${source}:`;
  if (!name.startsWith(expectedPrefix)) return null;
  const cacheName = name.slice(expectedPrefix.length);
  const username = cleanUsername(cacheName.split(":")[0]);
  if (!username) return null;
  return {
    name,
    cacheName,
    username,
    source,
    priority: graphCacheRangePriority(cacheName),
    ts: Number(key?.metadata?.ts || 0),
  };
}

function compareGraphCacheCandidates(a, b) {
  if (a.priority !== b.priority) return b.priority - a.priority;
  if (a.source !== b.source) return a.source === "edges" ? -1 : 1;
  return Number(b.ts || 0) - Number(a.ts || 0);
}

function graphUsernameOrder(username) {
  let hash = 2166136261;
  for (const char of String(username || "")) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function graphCacheRangePriority(cacheName) {
  const value = String(cacheName || "");
  if (value.endsWith(":all")) return Number.POSITIVE_INFINITY;
  const match = value.match(/:recent:(\d+)$/);
  const months = Number(match?.[1]);
  return Number.isFinite(months) ? months : 0;
}

async function readGraphIndexNodeCount(env) {
  const graph = graphIndexShape(await env.GAMES_CACHE.get(GRAPH_INDEX_KEY, { type: "json" }));
  return Object.keys(graph.nodes).length;
}

function archiveLimitFromCacheName(cacheName) {
  const parts = String(cacheName || "").split(":");
  if (parts[1] === "recent") {
    const limit = Number(parts[2]);
    return Number.isFinite(limit) ? limit : 6;
  }
  return parts[1] === "all" ? Infinity : 6;
}

function archiveLimitForRange(range) {
  if (range === "auto") return 6;
  if (range === "instant") return 2;
  if (range === "6") return 6;
  if (range === "12") return 12;
  if (range === "all") return Infinity;
  return 6;
}

async function handleWarm(url, request, env, ctx) {
  const statusOnly = url.searchParams.get("status") === "1";
  const indexOnly = url.searchParams.get("index") === "1";
  const graphStatusOnly = url.searchParams.get("graph") === "1";
  const force = url.searchParams.get("force") === "1";
  if (!statusOnly && !graphStatusOnly) {
    if (env.CACHE_WARMING_ENABLED !== true && env.CACHE_WARMING_ENABLED !== "true") {
      return json({ error: "cache warming is disabled" }, 403, "no-store");
    }
    if (!ownerAuthorized(request, env)) return json({ error: "unauthorized" }, 401, "no-store");
  }
  const status = await env.GAMES_CACHE.get(WARM_STATUS_KEY, { type: "json" });
  if (statusOnly) {
    const graphNodes = await readGraphIndexNodeCount(env);
    return json({ ok: true, status: publicWarmStatus({ ...status, graphNodes }) }, 200, "no-store");
  }
  if (graphStatusOnly) {
    const graph = graphIndexShape(await env.GAMES_CACHE.get(GRAPH_INDEX_KEY, { type: "json" }));
    const start = cleanUsername(url.searchParams.get("start"));
    const target = cleanUsername(url.searchParams.get("target"));
    return json({
      ok: true,
      graph: {
        nodes: Object.keys(graph.nodes).length,
        updatedAt: graph.updatedAt,
        hasStart: start ? Boolean(graph.nodes[start]) : null,
        hasTarget: target ? Boolean(graph.nodes[target]) : null,
      },
    }, 200, "no-store");
  }
  if (indexOnly) {
    const graphNodes = await rebuildGraphIndex(env);
    await env.GAMES_CACHE.put(WARM_STATUS_KEY, JSON.stringify({
      ...(status || {}),
      release: WORKER_RELEASE,
      status: "ready",
      updatedAt: Date.now(),
      graphNodes,
    }), { expirationTtl: KV_RETENTION_SECONDS, metadata: { type: "warm" } });
    return json({ ok: true, graphNodes, status: publicWarmStatus({ ...status, status: "ready", updatedAt: Date.now(), graphNodes }) }, 200, "no-store");
  }
  const age = Date.now() - (Number.isFinite(status?.updatedAt) ? status.updatedAt : 0);
  const currentRelease = status?.release === WORKER_RELEASE;
  if (!force && currentRelease && status?.status === "queued" && age < 5 * 60 * 1000) {
    return json({ ok: true, status: publicWarmStatus(status), skipped: true }, 200, "no-store");
  }
  if (!force && currentRelease && status?.status === "ready" && age < WARM_INTERVAL_SECONDS * 1000) {
    return json({ ok: true, status: publicWarmStatus(status), skipped: true }, 200, "no-store");
  }

  const next = {
    release: WORKER_RELEASE,
    status: "queued",
    updatedAt: Date.now(),
    warmed: Number.isFinite(status?.warmed) ? status.warmed : 0,
    fragments: Number.isFinite(status?.fragments) ? status.fragments : 0,
    graphNodes: Number.isFinite(status?.graphNodes) ? status.graphNodes : 0,
    errors: 0,
  };
  await env.GAMES_CACHE.put(WARM_STATUS_KEY, JSON.stringify(next), {
    expirationTtl: KV_RETENTION_SECONDS,
    metadata: { type: "warm" },
  });

  const warmPromise = warmLeaderboardTargets(env).catch((error) => {
    console.warn(JSON.stringify({
      event: "warm_failed",
      message: error?.message || String(error),
    }));
    return env.GAMES_CACHE.put(WARM_STATUS_KEY, JSON.stringify({
      release: WORKER_RELEASE,
      status: "failed",
      updatedAt: Date.now(),
      error: error?.message || String(error),
      warmed: 0,
      fragments: 0,
      errors: 1,
    }), { expirationTtl: KV_RETENTION_SECONDS, metadata: { type: "warm" } });
  });
  if (ctx?.waitUntil) ctx.waitUntil(warmPromise);
  else await warmPromise;

  return json({ ok: true, status: publicWarmStatus(next) }, 202, "no-store");
}

async function warmLeaderboardTargets(env) {
  const startedAt = Date.now();
  const players = new Set(COMMON_WARM_TARGETS);
  const data = await fetchJSON("https://api.chess.com/pub/leaderboards", { cooldownKV: env.GAMES_CACHE });
  for (const key of ["live_rapid", "live_blitz", "live_bullet"]) {
    for (const row of (Array.isArray(data?.[key]) ? data[key] : []).slice(0, 10)) {
      const username = cleanUsername(row?.username);
      if (username) players.add(username);
      if (players.size >= WARM_PLAYER_LIMIT) break;
    }
  }

  let warmed = 0;
  let errors = 0;
  await runThrottled([...players].slice(0, WARM_PLAYER_LIMIT).map((username) => async () => {
    try {
      await readOrFetchProfile(env, username);
      await readOrFetchGames(env, { username, archiveLimit: 2 });
      warmed++;
    } catch {
      errors++;
    }
  }), 2);
  const fragments = await warmFastLaneFragments(env).catch((error) => {
    console.warn(JSON.stringify({
      event: "warm_fragments_failed",
      message: error?.message || String(error),
    }));
    errors++;
    return 0;
  });
  const graphNodes = 0; // Derived route indexes are no longer search inputs.

  await env.GAMES_CACHE.put(WARM_STATUS_KEY, JSON.stringify({
    release: WORKER_RELEASE,
    status: "ready",
    updatedAt: Date.now(),
    startedAt,
    warmed,
    fragments,
    graphNodes,
    errors,
  }), {
    expirationTtl: KV_RETENTION_SECONDS,
    metadata: { type: "warm" },
  });
}

function publicWarmStatus(status) {
  const updatedAt = Number.isFinite(status?.updatedAt) ? status.updatedAt : Date.now();
  const graphNodes = Number.isFinite(status?.graphNodes) ? status.graphNodes : 0;
  const staleQueued = String(status?.status || "").toLowerCase() === "queued" &&
    graphNodes > 0 &&
    Date.now() - updatedAt > 5 * 60 * 1000;
  return {
    status: staleQueued ? "ready" : String(status?.status || "queued"),
    updatedAt,
    warmed: Number.isFinite(status?.warmed) ? status.warmed : 0,
    fragments: Number.isFinite(status?.fragments) ? status.fragments : 0,
    graphNodes,
    errors: Number.isFinite(status?.errors) ? status.errors : 0,
  };
}

async function warmFastLaneFragments(env) {
  return 0; // Warm raw proof inputs only; never generate cached route answers.

  const pairKeys = await listKvKeys(env, "search:pair:v2:", WARM_ROUTE_LIMIT);
  let fragments = 0;
  await runThrottled(pairKeys.map((key) => async () => {
    const record = await env.GAMES_CACHE.get(key.name, { type: "json", cacheTtl: 60 });
    const shaped = searchJobShape({
      id: `warm-${key.name}`.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80),
      start: record?.start,
      target: record?.target,
      range: record?.range,
      status: "found",
      chain: record?.chain,
      players: record?.players || {},
      stats: { fetched: 0, requests: 0, cached: 0, expanded: 0 },
    });
    if (shaped?.chain?.found) {
      await writeFastLaneFragments(env, shaped);
      fragments += Math.max(0, shaped.chain.path.length - 1);
    }
  }), 3);
  const unverifiedRoutes = await warmVerificationRoutes(env);
  const verifyDeadline = Date.now() + WARM_VERIFY_TIME_MS;
  const verifiedPairs = new Set();
  for (const entry of unverifiedRoutes) {
    if (Date.now() >= verifyDeadline) break;
    const pairKey = `${entry.start}|${entry.target}|${entry.range}`;
    if (verifiedPairs.has(pairKey)) continue;
    const stats = { fetched: 0, requests: 0, cached: 0, expanded: 0 };
    const hops = await verifyPathHops(
      env,
      entry.path,
      archiveLimitForRange(entry.range),
      stats,
      {
        allowDeep: entry.range === "all",
        proofHops: entry.hops,
      },
    );
    if (hops?.length !== entry.path.length - 1) continue;
    const shaped = searchJobShape({
      id: `warm-verified-${entry.pathKey}`.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80),
      start: entry.start,
      target: entry.target,
      range: entry.range,
      status: "found",
      chain: {
        target: entry.target,
        display: entry.target,
        found: true,
        length: entry.steps,
        path: entry.path,
        hops,
      },
      players: {},
      stats,
    });
    if (shaped?.chain?.found) {
      await writePairChain(env, shaped);
      await writeFastLaneFragments(env, shaped);
      verifiedPairs.add(pairKey);
      fragments += Math.max(0, shaped.chain.path.length - 1);
    }
  }
  return fragments;
}

async function warmVerificationRoutes(env) {
  const leaderboardRoutes = normalizeEntries(await env.GAMES_CACHE.get("leaderboard:entries", "json") || [])
    .map((entry) => ({
      source: "leaderboard",
      start: entry.start,
      target: entry.target,
      path: entry.path,
      hops: entry.hops,
      steps: entry.steps,
      range: entry.range,
      ts: entry.ts,
      pathKey: entry.pathKey || chainKey(entry.path),
    }));
  const analyticsRoutes = normalizeAnalyticsEvents(await env.GAMES_CACHE.get(ANALYTICS_EVENTS_KEY, "json") || [])
    .filter((event) =>
      ["found", "saved"].includes(event.outcome) &&
      Array.isArray(event.path) &&
      event.path.length >= 2)
    .map((event) => {
      const path = normalizePath(event.start, event.target, event.path);
      return {
        source: "analytics",
        start: event.start,
        target: event.target,
        path,
        hops: event.hops,
        steps: Math.max(0, path.length - 1),
        range: cleanRange(event.range) || "auto",
        ts: event.ts,
        pathKey: chainKey(path),
      };
    });
  const legacyRoutes = await legacyPairWarmRoutes(env);
  const byPath = new Map();
  for (const route of [...legacyRoutes, ...leaderboardRoutes, ...analyticsRoutes]) {
    if (!route.start || !route.target || !Array.isArray(route.path) || route.path.length < 2) continue;
    const key = `${route.start}|${route.target}|${route.range}|${route.pathKey}`;
    const current = byPath.get(key);
    if (!current ||
        warmRouteSourcePriority(route.source) < warmRouteSourcePriority(current.source) ||
        (route.source === current.source && route.ts > current.ts)) {
      byPath.set(key, route);
    }
  }
  const pairCounts = new Map();
  return [...byPath.values()]
    .sort((a, b) =>
      warmTargetPriority(a.target) - warmTargetPriority(b.target) ||
      warmRouteSourcePriority(a.source) - warmRouteSourcePriority(b.source) ||
      a.steps - b.steps ||
      b.ts - a.ts)
    .filter((route) => {
      const pairKey = `${route.start}|${route.target}|${route.range}`;
      const count = pairCounts.get(pairKey) || 0;
      pairCounts.set(pairKey, count + 1);
      return count < 3;
    })
    .slice(0, WARM_VERIFY_ROUTE_LIMIT * 3);
}

async function legacyPairWarmRoutes(env) {
  const [legacyKeys, currentKeys] = await Promise.all([
    listKvKeys(env, "search:pair:", WARM_ROUTE_LIMIT),
    listKvKeys(env, "search:pair:v2:", WARM_ROUTE_LIMIT),
  ]);
  const currentPairs = new Set(currentKeys.map((item) => item.name));
  const selected = legacyKeys
    .map((item) => item.name)
    .filter((key) => !key.startsWith("search:pair:v2:"))
    .map((key) => ({ key, parts: legacyPairKeyParts(key) }))
    .filter((item) =>
      item.parts &&
      !currentPairs.has(pairChainKey(
        item.parts.start,
        item.parts.target,
        item.parts.range,
      )))
    .sort((a, b) =>
      warmTargetPriority(a.parts.target) - warmTargetPriority(b.parts.target) ||
      a.key.localeCompare(b.key))
    .slice(0, WARM_VERIFY_ROUTE_LIMIT * 4);
  const records = await runThrottled(selected.map((item) => async () => {
    const raw = await env.GAMES_CACHE.get(item.key, { type: "json", cacheTtl: 60 });
    return pairChainShape(
      raw,
      item.parts.start,
      item.parts.target,
      item.parts.range,
    );
  }), 3);
  return records.filter(Boolean).map((record) => ({
    source: "legacy-pair",
    start: record.start,
    target: record.target,
    path: record.chain.path,
    hops: record.chain.hops,
    steps: Math.max(0, record.chain.path.length - 1),
    range: record.range,
    ts: record.savedAt || 0,
    pathKey: chainKey(record.chain.path),
  }));
}

function legacyPairKeyParts(key) {
  const match = String(key || "").match(/^search:pair:([^:]+):([^:]+):(auto|instant|6|12|all)$/);
  if (!match) return null;
  const start = cleanUsername(match[1]);
  const target = cleanUsername(match[2]);
  const range = cleanRange(match[3]) || "auto";
  return start && target && start !== target ? { start, target, range } : null;
}

function warmTargetPriority(target) {
  const index = COMMON_WARM_TARGETS.indexOf(cleanUsername(target));
  return index >= 0 ? index : COMMON_WARM_TARGETS.length;
}

function warmRouteSourcePriority(source) {
  if (source === "legacy-pair") return 0;
  if (source === "leaderboard") return 1;
  return 2;
}

async function listKvKeys(env, prefix, max) {
  const keys = [];
  let cursor;
  do {
    const limit = Math.max(1, Math.min(1000, max - keys.length));
    const page = await env.GAMES_CACHE.list({ prefix, limit, cursor });
    keys.push(...(page.keys || []));
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor && keys.length < max);
  return keys.slice(0, max);
}

async function handleShareCreate(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const rateLimitKey = `share:ratelimit:${ip}`;
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "bad json" }, 400);
  }

  const share = shareRecordShape(body);
  if (!share) return json({ error: "invalid share" }, 400, "no-store");

  const shareWindow = await readSubmitWindow(env.GAMES_CACHE, rateLimitKey);
  if (shareWindow.count >= MAX_SHARES_PER_WINDOW) {
    const retryAfter = Math.max(
      1,
      SUBMIT_WINDOW_SECONDS - Math.floor((Date.now() - shareWindow.startedAt) / 1000),
    );
    return json({
      error: "too many share requests, wait a moment",
      retryAfter,
    }, 429, "no-store", { "Retry-After": String(retryAfter) });
  }
  await env.GAMES_CACHE.put(rateLimitKey, JSON.stringify({
    startedAt: shareWindow.startedAt,
    count: shareWindow.count + 1,
  }), { expirationTtl: SUBMIT_WINDOW_SECONDS * 2 });

  const verificationStats = { fetched: 0, requests: 0, cached: 0, expanded: 0 };
  const verifiedHops = await verifyPathHops(
    env,
    share.chain.path,
    Infinity,
    verificationStats,
    {
      proofHops: share.chain.hops,
      exactProofOnly: true,
    },
  );
  if (verifiedHops?.length !== share.chain.path.length - 1) {
    return json({
      error: "share proof could not be verified",
    }, 422, "no-store");
  }
  const verifiedShare = {
    ...share,
    chain: {
      ...share.chain,
      hops: verifiedHops,
    },
  };
  const id = await shareIdForRecord(verifiedShare);
  const record = {
    ...verifiedShare,
    id,
    createdAt: Date.now(),
  };
  record.proofVerification = await verifiedShareProofMarker(record);
  await env.GAMES_CACHE.put(`share:${id}`, JSON.stringify(record), {
    expirationTtl: SHARE_TTL_SECONDS,
    metadata: {
      type: "share",
      start: verifiedShare.start,
      target: verifiedShare.target,
    },
  });
  return json({ ok: true, id, share: publicShareRecord(record) }, 200, "no-store");
}

async function handleShareRead(url, env) {
  const id = cleanShareId(url.searchParams.get("id") || url.searchParams.get("c"));
  if (!id) return json({ error: "missing id" }, 400, "no-store");
  const cacheKey = `share:${id}`;
  const storedRecord = await env.GAMES_CACHE.get(cacheKey, { type: "json", cacheTtl: 60 });
  const record = shareRecordShape(storedRecord);
  if (!record) return json({ error: "share not found" }, 404, "no-store");
  let verifiedRecord = record;
  if (!await hasTrustedShareProofMarker(storedRecord, record)) {
    const verificationStats = { fetched: 0, requests: 0, cached: 0, expanded: 0 };
    const outcome = await verifyExactSharePath(
      env,
      record.chain.path,
      record.chain.hops,
      verificationStats,
    );
    if (outcome.state === "invalid") {
      await env.GAMES_CACHE.delete(cacheKey).catch(() => {});
      return json({ error: "share proof is invalid" }, 404, "no-store");
    }
    if (outcome.state !== "verified" || outcome.hops.length !== record.chain.path.length - 1) {
      return json(
        { error: "share proof is temporarily unavailable" },
        503,
        "no-store",
        { "Retry-After": "30" },
      );
    }
    verifiedRecord = {
      ...record,
      chain: {
        ...record.chain,
        hops: outcome.hops,
      },
    };
    const upgradedStoredRecord = {
      ...storedRecord,
      ...verifiedRecord,
      id,
      proofVerification: await verifiedShareProofMarker(verifiedRecord),
    };
    await env.GAMES_CACHE.put(cacheKey, JSON.stringify(upgradedStoredRecord), {
      expirationTtl: SHARE_TTL_SECONDS,
      metadata: {
        type: "share",
        start: verifiedRecord.start,
        target: verifiedRecord.target,
      },
    });
  }
  const upgraded = await upgradeShareRecord(env, verifiedRecord).catch(() => verifiedRecord);
  return json({ ok: true, id, share: publicShareRecord({ ...upgraded, id }) }, 200, "public, max-age=60");
}

async function upgradeShareRecord(env, record) {
  const shaped = shareRecordShape(record);
  if (!shaped?.chain?.found) return record;
  const currentPair = pairChainShape({
    start: shaped.start,
    target: shaped.target,
    range: "auto",
    chain: shaped.chain,
    players: shaped.players,
    savedAt: shaped.ts,
    checkedAt: shaped.ts,
  }, shaped.start, shaped.target, "auto");
  const savedPair = await readPairChain(env, shaped.start, shaped.target, "auto");
  const bestBeforeCachedBfs = bestPairChain([currentPair, savedPair]);
  const bestBeforeSteps = chainStepCount(bestBeforeCachedBfs?.chain);
  const cachedBfsPair = Number.isFinite(bestBeforeSteps) && bestBeforeSteps <= 2
    ? null
    : await readCachedBfsPair(env, shaped.start, shaped.target, "auto").catch(() => null);
  const best = bestPairChain([currentPair, savedPair, cachedBfsPair]);
  if (!best?.chain?.found || !isPairShorterThan(best, currentPair)) return record;

  const players = { ...shaped.players, ...(best.players || {}) };
  await writePairChain(env, {
    id: cleanAnalyticsId(`share-${shaped.start}-${shaped.target}`) || crypto.randomUUID(),
    start: shaped.start,
    target: shaped.target,
    range: "auto",
    status: "found",
    chain: best.chain,
    players,
    stats: { fetched: 0, requests: 0, cached: 2, expanded: 0 },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  return {
    ...record,
    start: shaped.start,
    target: shaped.target,
    chain: best.chain,
    players,
    ts: best.savedAt || shaped.ts,
  };
}

function shareRecordShape(value) {
  if (!value || typeof value !== "object") return null;
  const rawChain = value.chain && typeof value.chain === "object"
    ? value.chain
    : value;
  const target = cleanUsername(rawChain.target || value.target);
  const chain = chainShape(rawChain, target);
  if (!chain?.found || !target || !Array.isArray(chain.path) || chain.path.length < 2) return null;
  const start = cleanUsername(value.start || chain.path[0]);
  const normalizedPath = normalizePath(start, target, chain.path);
  if (normalizedPath.length < 2 || normalizedPath[0] !== start || normalizedPath[normalizedPath.length - 1] !== target) {
    return null;
  }
  const hops = chain.hops.length === normalizedPath.length - 1
    ? chain.hops
    : [];
  if (hops.length !== normalizedPath.length - 1) return null;
  return {
    v: 1,
    start,
    target,
    chain: {
      ...chain,
      target,
      length: Math.max(0, normalizedPath.length - 1),
      path: normalizedPath,
      hops,
      quality: qualityShape(chain.quality || value.quality),
    },
    players: cleanSharePlayers(value.players || rawChain.players),
    ts: Number.isFinite(value.ts) ? value.ts : Date.now(),
  };
}

function cleanSharePlayers(value) {
  const players = {};
  if (!value || typeof value !== "object") return players;
  for (const [rawUsername, rawProfile] of Object.entries(value)) {
    const username = cleanUsername(rawUsername);
    if (!username || !rawProfile || typeof rawProfile !== "object") continue;
    players[username] = {
      username,
      avatar: cleanHttpUrl(rawProfile.avatar),
      title: String(rawProfile.title || "").slice(0, 12),
      name: String(rawProfile.name || "").slice(0, 80),
      url: cleanHttpUrl(rawProfile.url),
      country: cleanCountry(countryFromProfile(rawProfile.country)),
      followers: cleanNonNegativeNumber(rawProfile.followers, 100000000),
      joined: cleanNonNegativeNumber(rawProfile.joined, 4102444800),
      lastOnline: cleanNonNegativeNumber(rawProfile.lastOnline || rawProfile.last_online, 4102444800),
      status: String(rawProfile.status || "").slice(0, 24),
      location: String(rawProfile.location || "").slice(0, 80),
      fide: cleanNonNegativeNumber(rawProfile.fide, 4000),
    };
  }
  return players;
}

function publicShareRecord(record) {
  const shaped = shareRecordShape(record);
  if (!shaped) return null;
  return {
    v: 1,
    id: cleanShareId(record?.id),
    target: shaped.target,
    display: shaped.chain.display,
    length: shaped.chain.length,
    path: shaped.chain.path,
    hops: shaped.chain.hops,
    players: shaped.players,
    quality: shaped.chain.quality,
    ts: shaped.ts,
  };
}

async function shareIdForRecord(record) {
  return (await shareProofFingerprint(record)).slice(0, SHARE_ID_LENGTH);
}

async function shareProofFingerprint(record) {
  const canonical = JSON.stringify({
    start: record.start,
    target: record.target,
    path: record.chain.path,
    hops: record.chain.hops.map((hop) => ({ from: hop.from, to: hop.to, url: hop.url })),
  });
  const bytes = new TextEncoder().encode(canonical);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return base64UrlBytes(new Uint8Array(digest));
}

async function verifiedShareProofMarker(record) {
  return {
    schema: 1,
    state: "verified",
    fingerprint: await shareProofFingerprint(record),
    verifiedAt: Date.now(),
  };
}

async function hasTrustedShareProofMarker(storedRecord, shapedRecord) {
  const marker = storedRecord?.proofVerification;
  return marker?.schema === 1 &&
    marker.state === "verified" &&
    Number.isFinite(marker.verifiedAt) &&
    marker.verifiedAt > 0 &&
    typeof marker.fingerprint === "string" &&
    marker.fingerprint === await shareProofFingerprint(shapedRecord);
}

async function handleSubmit(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const rateLimitKey = `leaderboard:ratelimit:${ip}`;

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "bad json" }, 400);
  }

  const start = cleanUsername(body.start);
  const target = cleanUsername(body.target);
  const range = cleanRange(body.range) || "auto";
  const submittedLength = parseInt(body.length, 10);
  const path = Array.isArray(body.path)
    ? body.path.slice(0, MAX_CHAIN_NODES).map(cleanUsername).filter(Boolean)
    : [];
  const normalizedPath = normalizePath(start, target, path);
  const submittedHops = cleanHopList(body.hops);
  let hops = submittedHops.length === normalizedPath.length - 1 ? submittedHops : [];
  const steps = Math.max(0, normalizedPath.length - 1);
  const length = connectionCount(normalizedPath, submittedLength);
  const pathKey = chainKey(normalizedPath);

  if (!start || !target || start === target || normalizedPath.length < 2 ||
      !Number.isFinite(length) || length < 0 || length > MAX_CHAIN_NODES - 2) {
    return json({ error: "missing fields" }, 400);
  }
  if (isBlockedUsername(start) || isBlockedUsername(target) || pathHasBlockedUser(normalizedPath)) {
    return json({ ok: true, skipped: true }, 200, "no-store");
  }
  const submitWindow = await readSubmitWindow(env.GAMES_CACHE, rateLimitKey);
  if (submitWindow.count >= MAX_SUBMITS_PER_WINDOW) {
    return json({
      error: "too many submissions, wait a moment",
      retryAfter: Math.max(1, SUBMIT_WINDOW_SECONDS - Math.floor((Date.now() - submitWindow.startedAt) / 1000)),
    }, 429);
  }
  await env.GAMES_CACHE.put(rateLimitKey, JSON.stringify({
    startedAt: submitWindow.startedAt,
    count: submitWindow.count + 1,
  }), { expirationTtl: SUBMIT_WINDOW_SECONDS * 2 });

  const verificationStats = { fetched: 0, requests: 0, cached: 0, expanded: 0 };
  const boundJob = await bindVerifiedJobSubmission({
    submission: { searchId: body.serverSearchId, start, target, range, path: normalizedPath, hops: submittedHops },
    readSearchJob: id => readSearchJob(env, id),
    policyVersion: SEARCH_POLICY_VERSION,
    validSinceMonth,
    maxAgeMs: SEARCH_JOB_TTL_SECONDS * 1000,
  }).catch(() => null);
  // No matching job means the original range-limited verifier still applies.
  // A client floor/search ID never widens that legacy proof scope.
  const verifiedHops = boundJob?.hops || await verifyPathHops(
    env,
    normalizedPath,
    archiveLimitForRange(range),
    verificationStats,
    {
      allowDeep: range === "all",
      proofHops: submittedHops,
    },
  );
  if (verifiedHops?.length !== normalizedPath.length - 1) {
    return json({
      ok: true,
      skipped: true,
      reason: "route proofs are not verified in the Worker cache",
    }, 202, "no-store");
  }
  hops = verifiedHops;

  const entries = normalizeEntries(await env.GAMES_CACHE.get("leaderboard:entries", "json") || []);
  const key = `${start}|${target}|${range}`;
  const entry = {
    start,
    target,
    range,
    length,
    connections: length,
    steps,
    path: normalizedPath,
    hops,
    pathKey,
    ts: Date.now(),
  };
  const samePairEntries = entries.filter((item) =>
    `${item.start}|${item.target}|${item.range}` === key);
  const bestSamePair = samePairEntries.sort(comparePairRoutes)[0] || null;

  if (bestSamePair && !isBetterPairRoute(entry, bestSamePair)) {
    if (entry.pathKey === bestSamePair.pathKey &&
        hops.length === normalizedPath.length - 1 &&
        cleanHopList(bestSamePair.hops).length !== hops.length) {
      const nextEntries = entries.map((item) => item.pathKey === bestSamePair.pathKey
        ? { ...item, hops, ts: Date.now() }
        : item);
      await env.GAMES_CACHE.put("leaderboard:entries", JSON.stringify(nextEntries));
      await cacheSubmittedRoute(env, start, target, range, normalizedPath, hops, steps, pathKey);
      return json({
        ok: true,
        deduped: true,
        reason: "same-chain-proof-updated",
        entry: { ...bestSamePair, hops },
      }, 200, "no-store");
    }
    return json({
      ok: true,
      deduped: true,
      reason: "existing-route-is-shorter",
      entry: bestSamePair,
    }, 200, "no-store");
  }

  const replaced = samePairEntries.length;
  const nextEntries = entries.filter((item) =>
    `${item.start}|${item.target}|${item.range}` !== key);
  nextEntries.push(entry);

  nextEntries.sort((a, b) => b.length - a.length || b.steps - a.steps || b.ts - a.ts);
  if (nextEntries.length > MAX_LEADERBOARD_ENTRIES) nextEntries.length = MAX_LEADERBOARD_ENTRIES;

  await env.GAMES_CACHE.put("leaderboard:entries", JSON.stringify(nextEntries));

  await cacheSubmittedRoute(env, start, target, range, normalizedPath, hops, steps, pathKey);

  return json({ ok: true, entry, replaced }, 200, "no-store");
}

function comparePairRoutes(a, b) {
  if (a.steps !== b.steps) return a.steps - b.steps;
  const aProofs = cleanHopList(a.hops).length;
  const bProofs = cleanHopList(b.hops).length;
  if (aProofs !== bProofs) return bProofs - aProofs;
  return b.ts - a.ts;
}

function isBetterPairRoute(candidate, current) {
  if (!current) return true;
  return comparePairRoutes(candidate, current) < 0;
}

async function cacheSubmittedRoute(env, start, target, range, path, hops, steps, pathKey) {
  if (cleanHopList(hops).length !== path.length - 1) return false;
  const stats = { fetched: 0, requests: 0, cached: 0, expanded: 0 };
  const verifiedHops = await verifyPathHops(
    env,
    path,
    archiveLimitForRange(range),
    stats,
    {
      allowDeep: range === "all",
      proofHops: hops,
    },
  );
  if (verifiedHops?.length !== path.length - 1) return false;
  const chain = {
    target,
    display: target,
    found: true,
    length: steps,
    path,
    hops: verifiedHops,
  };
  const submitJob = searchJobShape({
    id: `submit-${pathKey}`.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80),
    start,
    target,
    range,
    status: "found",
    chain,
    players: {},
    stats: { fetched: 0, requests: 0, cached: 0, expanded: 0 },
  });
  if (submitJob?.chain?.found) {
    await writePairChain(env, submitJob);
    await writeFastLaneFragments(env, submitJob);
    return true;
  }
  return false;
}

async function handleAnalyticsEvent(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const rateLimitKey = `analytics:ratelimit:${ip}`;

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "bad json" }, 400);
  }

  const event = analyticsEventShape(body, request);
  if (!event) return json({ error: "missing fields" }, 400);

  const submitWindow = await readSubmitWindow(env.GAMES_CACHE, rateLimitKey);
  if (submitWindow.count >= MAX_ANALYTICS_EVENTS_PER_WINDOW) {
    return json({
      error: "too many events, wait a moment",
      retryAfter: Math.max(1, SUBMIT_WINDOW_SECONDS - Math.floor((Date.now() - submitWindow.startedAt) / 1000)),
    }, 429);
  }

  await saveAnalyticsEvent(env, event);
  await env.GAMES_CACHE.put(rateLimitKey, JSON.stringify({
    startedAt: submitWindow.startedAt,
    count: submitWindow.count + 1,
  }), { expirationTtl: SUBMIT_WINDOW_SECONDS * 2 });

  return json({ ok: true }, 200, "no-store");
}

async function handleAnalytics(url, request, env) {
  if (!ownerAuthorized(request, env)) return json({ error: "unauthorized" }, 401, "no-store");

  const parsedLimit = parseInt(url.searchParams.get("limit") || "30", 10);
  const limit = Math.max(1, Math.min(MAX_ANALYTICS_LIMIT, Number.isFinite(parsedLimit) ? parsedLimit : 30));
  const outcome = analyticsOutcomeFilter(url.searchParams.get("outcome"));
  const username = cleanPartialUsername(url.searchParams.get("username"));
  const target = cleanUsername(url.searchParams.get("target"));
  const from = cleanTimestampMs(url.searchParams.get("from"));
  const to = cleanTimestampMs(url.searchParams.get("to"));
  const allEvents = normalizeAnalyticsEvents(await env.GAMES_CACHE.get(ANALYTICS_EVENTS_KEY, "json") || []);
  const events = allEvents.filter((event) => {
    if (outcome && event.outcome !== outcome) return false;
    if (target && event.target !== target) return false;
    if (from && event.ts < from) return false;
    if (to && event.ts > to) return false;
    if (username) {
      const haystack = [event.start, event.target, ...(Array.isArray(event.path) ? event.path : [])]
        .join(" ");
      if (!haystack.includes(username)) return false;
    }
    return true;
  });
  return json({
    events: events.slice(0, limit),
    total: events.length,
    storedTotal: allEvents.length,
    filters: { outcome, username, target, from, to },
    generatedAt: Date.now(),
  }, 200, "no-store");
}

async function saveAnalyticsEvent(env, event, options = {}) {
  if (!event) return;
  const shapedEvent = normalizeAnalyticsEvents([event])[0] || event;
  const events = normalizeAnalyticsEvents(await env.GAMES_CACHE.get(ANALYTICS_EVENTS_KEY, "json") || []);
  const existingIndex = events.findIndex((item) => item.id === shapedEvent.id);
  if (existingIndex >= 0) {
    const existing = events[existingIndex];
    events.splice(existingIndex, 1);
    events.unshift({ ...existing, ...shapedEvent, firstTs: existing.firstTs || existing.ts || shapedEvent.ts });
  } else {
    events.unshift(shapedEvent);
  }
  if (events.length > MAX_ANALYTICS_EVENTS) events.length = MAX_ANALYTICS_EVENTS;

  await env.GAMES_CACHE.put(ANALYTICS_EVENTS_KEY, JSON.stringify(events), {
    expirationTtl: KV_RETENTION_SECONDS,
    metadata: { type: "analytics" },
  });
  if (!options.skipRoutePromotion && ["found", "saved"].includes(shapedEvent.outcome) && shapedEvent.path.length >= 2 && shapedEvent.hops.length === shapedEvent.path.length - 1) {
    await cacheSubmittedRoute(
      env,
      shapedEvent.start,
      shapedEvent.target,
      cleanRange(shapedEvent.range) || "auto",
      shapedEvent.path,
      shapedEvent.hops,
      shapedEvent.path.length - 1,
      chainKey(shapedEvent.path),
    );
  }
}

async function readSearchJob(env, id, generation = null) {
  const durable = await durableSearchJobRequest(env, id, "read", {}, { timeoutMs: SEARCH_DURABLE_READ_TIMEOUT_MS });
  if (durable.used && durable.job) {
    const job=durable.job;
    if (generation && !generationMatches(job, generation)) {
      if (job.generation) throw new SearchAttemptChanged();
      return null;
    }
    if(!job.runControl?.stopReason&&(isActiveSearchStatus(job.status)||(job.status==='found'&&job.shortestVerified!==true))&&!job.search.pagedSearchRequested&&!job.search.pagedSearch&&env.SEARCH_JOBS) {
      // Preserve the incumbent, invalidate the old bounded lease, and restart
      // traversal from its roots using the new lossless native queue.
      return await updateSearchJob(env,id,{search:{...initialSearchState(job.start,job.target),
        profileChecked:job.search.profileChecked,fastLaneChecked:true,pagedSearchRequested:true},
        status:'running',processingUntil:0,processingToken:'',shortestVerified:false,
        progress:'Resuming the saved route with a full-history search.'}, searchGeneration(job))||job;
    }
    return job;
  }
  const record = await env.GAMES_CACHE.get(searchJobKey(id), { type: "json" });
  if (generation && !generationMatches(record, generation)) return null;
  const job = record?.policyVersion === SEARCH_POLICY_VERSION
    ? searchJobShape({ ...record, createdAt: Number.isFinite(record.createdAt) ? record.createdAt : 0 }) : null;
  if (job?.runControl.stopReason && !record.runControl?.stopReason) {
    await env.GAMES_CACHE.put(searchJobKey(id), JSON.stringify(job), { expirationTtl: SEARCH_JOB_TTL_SECONDS });
    await writePublicSearchJob(env, job);
  }
  return job;
}

async function writeSearchJob(env, job) {
  const shaped = searchJobShape(job);
  const durable = await durableSearchJobRequest(env, shaped.id, "write", { job: shaped }, { timeoutMs: SEARCH_DURABLE_WRITE_TIMEOUT_MS });
  if (durable.used) {
    if (durable.job) await writePublicSearchJob(env, durable.job);
    return durable.job;
  }
  await env.GAMES_CACHE.put(searchJobKey(shaped.id), JSON.stringify(shaped), {
    expirationTtl: SEARCH_JOB_TTL_SECONDS,
    metadata: { type: "search-job", start: shaped.start, target: shaped.target },
  });
  await writePublicSearchJob(env, shaped);
  return shaped;
}

async function startSearchJob(env, requested, existing) {
  const durable = await durableSearchJobRequest(env, requested.id, "start",
    { job: requested, previous: searchAttemptStamp(existing) }, { timeoutMs: SEARCH_DURABLE_WRITE_TIMEOUT_MS });
  if (durable.used) {
    if (durable.job?.generation === requested.generation) await writePublicSearchJob(env, durable.job);
    return durable.job;
  }
  return writeSearchJob(env, requested);
}

async function updateSearchJob(env, id, patch, generation, expectedLease) {
  const durable = await durableSearchJobRequest(env, id, "update", { patch, generation, expectedLease }, { timeoutMs: SEARCH_DURABLE_WRITE_TIMEOUT_MS });
  if (durable.used) {
    if (durable.job) await writePublicSearchJob(env, durable.job);
    return durable.job;
  }
  const current = await readSearchJob(env, id);
  if (!current || !generationMatches(current, generation) || !matchesSearchLease(current, expectedLease)) return null;
  if (current.runControl?.stopReason) return current;
  return writeSearchJob(env, boundSearchRun({
    ...current,
    ...patch,
    stats: patch.stats || current.stats,
    updatedAt: Date.now(),
  }, current));
}

async function claimSearchJob(env, id, token, leaseMs, generation) {
  const durable = await durableSearchJobRequest(env, id, "claim", { token, leaseMs, generation }, { timeoutMs: SEARCH_DURABLE_WRITE_TIMEOUT_MS });
  if (durable.used) {
    if (durable.job) await writePublicSearchJob(env, durable.job);
    return durable.job;
  }
  const current = await readSearchJob(env, id);
  if (!current || !generationMatches(current, generation) || !isActiveSearchStatus(current.status)) return null;
  if (Number(current.processingUntil || 0) > Date.now() && current.processingToken !== token) return current;
  return writeSearchJob(env, boundSearchRun({
    ...current,
    status: "running",
    processingToken: token,
    processingUntil: Date.now() + leaseMs,
    updatedAt: Date.now(),
  }, current, true));
}

async function updateOwnedSearchJob(env, id, token, patch, generation) {
  const durable = await durableSearchJobRequest(env, id, "update-owned", { token, patch, generation }, { timeoutMs: SEARCH_DURABLE_WRITE_TIMEOUT_MS });
  if (durable.used) {
    if (durable.job) await writePublicSearchJob(env, durable.job);
    return durable.job;
  }
  const current = await readSearchJob(env, id);
  if (!current || !generationMatches(current, generation) || current.runControl?.stopReason || current.processingToken !== token) return null;
  return writeSearchJob(env, boundSearchRun({
    ...current,
    ...patch,
    processingToken: patch.processingToken ?? token,
    stats: patch.stats || current.stats,
    updatedAt: Date.now(),
  }, current));
}

async function readPublicSearchJob(env, id, generation = null) {
  const cleanId = cleanAnalyticsId(id);
  if (!cleanId) return null;
  let finished = null;
  try {
    const record = await env.GAMES_CACHE.get(searchFinishedJobKey(cleanId), { type: "json" });
    if (record?.id === cleanId && (!generation || generationMatches(record, generation)) &&
        Number.isFinite(record.createdAt) && isFinishedPublicJob(record)) {
      const shaped = publicSearchJobShape(record);
      if (shaped && shaped.start !== shaped.target) finished = shaped;
    }
  } catch { /* An optional completed snapshot must not hide the legacy fallback. */ }
  let current = null;
  let currentCreatedAt;
  try {
    const record = await env.GAMES_CACHE.get(searchPublicJobKey(cleanId), { type: "json" });
    if (record?.id === cleanId && (!generation || generationMatches(record, generation))) {
      current = publicSearchJobShape(record);
      currentCreatedAt = record.createdAt;
    }
  } catch (error) {
    if (!finished) throw error;
  }
  if (!finished) return current;
  if (current && current.start !== current.target &&
      Number.isFinite(currentCreatedAt) && currentCreatedAt > finished.createdAt) {
    return current;
  }
  return finished;
}

function isFinishedPublicJob(job) {
  return ["not_found", "timeout"].includes(job?.status) ||
    (job?.status === "found" && (job.shortestVerified === true || Boolean(job.runControl?.stopReason)));
}

async function writePublicSearchJob(env, job) {
  const publicJob = publicSearchJob(job);
  if (!publicJob?.id) return null;
  let recent = publicSearchWrites.get(env.GAMES_CACHE);
  if (!recent) {
    recent = new Map();
    publicSearchWrites.set(env.GAMES_CACHE, recent);
  }
  const serialized = JSON.stringify(publicJob);
  const critical = JSON.stringify([publicJob.generation, publicJob.status, publicJob.error, publicJob.chain,
    publicJob.shortestVerified, publicJob.incomplete, publicJob.runControl?.stopReason]);
  const previous = recent.get(publicJob.id);
  if (previous?.serialized === serialized ||
      (isActiveSearchStatus(publicJob.status) && previous?.critical === critical &&
       Date.now() - previous.at < SEARCH_PUBLIC_PROGRESS_INTERVAL_MS)) return publicJob;
  // Progress writes can finish after a result across request contexts. Keep
  // irreversible results in a different key so late progress cannot replace them.
  // Unverified found routes remain mutable because they may resume traversal.
  const key = isFinishedPublicJob(publicJob) ? searchFinishedJobKey(publicJob.id) : searchPublicJobKey(publicJob.id);
  await env.GAMES_CACHE.put(key, serialized, {
    expirationTtl: SEARCH_PUBLIC_JOB_TTL_SECONDS,
    metadata: { type: "search-public-job", start: publicJob.start, target: publicJob.target },
  });
  recent.delete(publicJob.id);
  recent.set(publicJob.id, { at: Date.now(), serialized, critical });
  if (recent.size > 128) recent.delete(recent.keys().next().value);
  return publicJob;
}

async function durableSearchJobRequest(env, id, action, payload = {}, options = {}) {
  const cleanId = cleanAnalyticsId(id);
  const local = env.__SEARCH_JOB_LOCAL;
  if (cleanId && local?.id === cleanId && local.object) {
    const result = await local.object.applyAction(action, payload);
    return {
      used: true,
      job: searchJobShape(result?.body?.job),
      timedOut: false,
    };
  }
  if (!cleanId || !env.SEARCH_JOBS) return { used: false, job: null };
  const stub = env.SEARCH_JOBS.getByName(searchDurableName(cleanId));
  const controller = new AbortController();
  const timeoutMs = Math.max(500, Number(options.timeoutMs) || SEARCH_DURABLE_WRITE_TIMEOUT_MS);
  const fetchPromise = stub.fetch(`https://search-job/${action}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json" },
    body: JSON.stringify(payload),
    signal: controller.signal,
  }).catch((error) => ({ searchJobRequestError: error }));
  const timeoutPromise = delay(timeoutMs).then(() => {
    controller.abort();
    return { searchJobRequestTimedOut: true };
  });
  const res = await Promise.race([fetchPromise, timeoutPromise]);
  if (res?.searchJobRequestTimedOut) return { used: true, job: null, timedOut: true };
  if (res?.searchJobRequestError) {
    return {
      used: true,
      job: null,
      timedOut: res.searchJobRequestError?.name === "AbortError",
    };
  }
  try {
    if (!res.ok) return { used: true, job: null };
    const data = await res.json();
    return { used: true, job: searchJobShape(data.job) };
  } catch {
    return { used: true, job: null };
  }
}

async function readPairChain(env, start, target, range) {
  const key = pairChainKey(start, target, range);
  const record = await env.GAMES_CACHE.get(key, { type: "json", cacheTtl: 60 });
  return pairChainShape(record, start, target, range);
}

function proofBearingRoute(chain, start, target) {
  const path=chain?.path,hops=chain?.hops;
  return chain?.found && Array.isArray(path) && path.length>=2 && path[0]===start && path.at(-1)===target &&
    new Set(path).size===path.length && Array.isArray(hops) && hops.length===path.length-1 &&
    hops.every((hop,index)=>hop.from===path[index]&&hop.to===path[index+1]&&/^https:\/\/www\.chess\.com\/game\/live\/[1-9]\d*$/.test(hop.url));
}

async function readVerifiedPairForDisplay(env,start,target,range) {
  const pairs=await Promise.all([...new Set([range,'all','auto'])].map(r=>readPairChain(env,start,target,r).catch(()=>null)));
  return pairs.filter(pair=>pair?.verificationVersion==='server-game-proofs-v1' && Number.isFinite(pair.verifiedAt) &&
    proofBearingRoute(pair.chain,start,target)).sort((a,b)=>chainStepCount(a.chain)-chainStepCount(b.chain)||b.verifiedAt-a.verifiedAt)[0]||null;
}

async function writePairChain(env, job) {
  const shaped = searchJobShape(job);
  if (!proofBearingRoute(shaped?.chain,shaped?.start,shaped?.target)) return null;
  await clearStartNoWins(env, shaped.start, shaped.range).catch(() => {});
  const key = pairChainKey(shaped.start, shaped.target, shaped.range);
  const current = await readPairChain(env, shaped.start, shaped.target, shaped.range);
  const currentSteps = chainStepCount(current?.chain);
  const nextSteps = chainStepCount(shaped.chain);
  const keepCurrent = current?.verificationVersion==='server-game-proofs-v1' && proofBearingRoute(current.chain,shaped.start,shaped.target) && currentSteps < nextSteps;
  const record = keepCurrent
    ? {
        ...current,
        checkedAt: Date.now(),
      }
    : {
        start: shaped.start,
        target: shaped.target,
        range: shaped.range,
        chain: shaped.chain,
        players: shaped.players || {},
        savedAt: current?.savedAt || Date.now(),
        checkedAt: Date.now(),
        verifiedAt: Date.now(),
        verificationVersion: 'server-game-proofs-v1',
      };
  await env.GAMES_CACHE.put(key, JSON.stringify(record), {
    expirationTtl: PAIR_CHAIN_TTL_SECONDS,
    metadata: {
      type: "pair-chain",
      start: shaped.start,
      target: shaped.target,
      range: shaped.range,
    },
  });
  return pairChainShape(record, shaped.start, shaped.target, shaped.range);
}

function startNoWinsKey(start, range) {
  return `search:nowins:v2:${cleanRange(range) || "auto"}:${cleanUsername(start)}`;
}

async function readStartNoWins(env, start, range) {
  const cleanStart = cleanUsername(start);
  if (!cleanStart) return null;
  const record = await env.GAMES_CACHE.get(startNoWinsKey(cleanStart, range), { type: "json", cacheTtl: 60 });
  const ts = Number(record?.ts || 0);
  if (record?.start !== cleanStart || Date.now() - ts >= START_NO_WINS_TTL_SECONDS * 1000) return null;
  return record;
}

async function writeStartNoWins(env, start, range) {
  const cleanStart = cleanUsername(start);
  if (!cleanStart) return null;
  const record = {
    start: cleanStart,
    range: cleanRange(range) || "auto",
    ts: Date.now(),
  };
  await env.GAMES_CACHE.put(startNoWinsKey(cleanStart, range), JSON.stringify(record), {
    expirationTtl: START_NO_WINS_TTL_SECONDS,
    metadata: { type: "start-no-wins", start: cleanStart, range: record.range },
  });
  return record;
}

async function clearStartNoWins(env, start, range) {
  const cleanStart = cleanUsername(start);
  if (!cleanStart) return;
  const ranges = [...new Set([cleanRange(range) || "auto", "auto"])];
  await Promise.all(ranges.map((item) => env.GAMES_CACHE.delete(startNoWinsKey(cleanStart, item))));
}

async function writeFastLaneFragments(env, job) {
  const shaped = searchJobShape(job);
  if (!shaped?.chain?.found || !Array.isArray(shaped.chain.path) || shaped.chain.path.length < 2) return;
  const ranges = [shaped.range];
  for (const range of ranges) {
    const key = fastLaneKey(shaped.target, range);
    const existing = await readFastLaneFragmentsForKey(env, key);
    const next = new Map(existing.map((fragment) => [fragment.path[0], fragment]));
    for (let i = 0; i < shaped.chain.path.length - 1; i++) {
      const path = shaped.chain.path.slice(i);
      const hops = cleanHopList(shaped.chain.hops.slice(i));
      if (path.length < 2 || hops.length !== path.length - 1) continue;
      const connector = path[0];
      const fragment = {
        target: shaped.target,
        range,
        path,
        hops,
        length: Math.max(0, path.length - 1),
        quality: shaped.chain.quality || routeQuality({ path, hops }, shaped.stats, "fast-lane"),
        savedAt: Date.now(),
      };
      const current = next.get(connector);
      if (!current || fragment.length < current.length || fragment.savedAt > current.savedAt) {
        next.set(connector, fragment);
      }
    }
    const fragments = [...next.values()]
      .map(fastLaneFragmentShape)
      .filter(Boolean)
      .sort((a, b) => a.length - b.length || b.savedAt - a.savedAt)
      .slice(0, FAST_LANE_FRAGMENT_LIMIT);
    await env.GAMES_CACHE.put(key, JSON.stringify({ target: shaped.target, range, fragments, updatedAt: Date.now() }), {
      expirationTtl: PAIR_CHAIN_TTL_SECONDS,
      metadata: { type: "fast-lane", target: shaped.target, range },
    });
  }
  await writeStartLaneFragments(env, shaped);
}

async function readFastLaneFragments(env, target, range) {
  const cleanTarget = cleanUsername(target);
  const exactRange = cleanRange(range) || "auto";
  const fragments = await readFastLaneFragmentsForKey(
    env,
    fastLaneKey(cleanTarget, exactRange),
  ).catch(() => []);
  const unique = new Map();
  for (const fragment of fragments) {
    if (!fragment || fragment.target !== cleanTarget) continue;
    const connector = fragment.path[0];
    const current = unique.get(connector);
    if (!current || fragment.length < current.length || fragment.savedAt > current.savedAt) {
      unique.set(connector, fragment);
    }
  }
  return [...unique.values()].sort((a, b) => a.length - b.length || b.savedAt - a.savedAt).slice(0, FAST_LANE_FRAGMENT_LIMIT);
}

async function writeStartLaneFragments(env, job) {
  const shaped = searchJobShape(job);
  if (!shaped?.chain?.found || !Array.isArray(shaped.chain.path) || shaped.chain.path.length < 2) return;
  const ranges = [shaped.range];
  const fullHops = cleanHopList(shaped.chain.hops);
  for (const range of ranges) {
    const key = startLaneKey(shaped.start, range);
    const existing = await readStartLaneFragmentsForKey(env, key);
    const next = new Map(existing.map((fragment) => [fragment.target, fragment]));
    for (let i = 1; i < shaped.chain.path.length; i++) {
      const path = shaped.chain.path.slice(0, i + 1);
      const hops = fullHops.slice(0, i);
      if (path.length < 2 || hops.length !== path.length - 1) continue;
      const target = path[path.length - 1];
      const fragment = {
        target,
        range,
        path,
        hops,
        length: Math.max(0, path.length - 1),
        quality: shaped.chain.quality || routeQuality({ path, hops }, shaped.stats, "start-lane"),
        savedAt: Date.now(),
      };
      const current = next.get(target);
      if (!current || fragment.length < current.length || fragment.savedAt > current.savedAt) {
        next.set(target, fragment);
      }
    }
    const fragments = [...next.values()]
      .map(fastLaneFragmentShape)
      .filter(Boolean)
      .sort((a, b) => a.length - b.length || b.savedAt - a.savedAt)
      .slice(0, START_LANE_FRAGMENT_LIMIT);
    await env.GAMES_CACHE.put(key, JSON.stringify({ start: shaped.start, range, fragments, updatedAt: Date.now() }), {
      expirationTtl: PAIR_CHAIN_TTL_SECONDS,
      metadata: { type: "start-lane", start: shaped.start, range },
    });
  }
}

async function readStartLaneFragments(env, start, range) {
  const cleanStart = cleanUsername(start);
  const exactRange = cleanRange(range) || "auto";
  const fragments = await readStartLaneFragmentsForKey(
    env,
    startLaneKey(cleanStart, exactRange),
  ).catch(() => []);
  const unique = new Map();
  for (const fragment of fragments) {
    if (!fragment || fragment.path?.[0] !== cleanStart) continue;
    const current = unique.get(fragment.target);
    if (!current || fragment.length < current.length || fragment.savedAt > current.savedAt) {
      unique.set(fragment.target, fragment);
    }
  }
  return [...unique.values()].sort((a, b) => a.length - b.length || b.savedAt - a.savedAt).slice(0, START_LANE_FRAGMENT_LIMIT);
}

async function readStartLaneFragmentsForKey(env, key) {
  const record = await env.GAMES_CACHE.get(key, { type: "json", cacheTtl: 60 });
  const fragments = Array.isArray(record?.fragments) ? record.fragments : [];
  return fragments.map(fastLaneFragmentShape).filter(Boolean);
}

async function readExactFastLanePair(env, start, target, range) {
  const cleanStart = cleanUsername(start);
  const cleanTarget = cleanUsername(target);
  if (!cleanStart || !cleanTarget || cleanStart === cleanTarget) return null;
  const fragments = await readFastLaneFragments(env, cleanTarget, range);
  const exact = fragments
    .filter((fragment) =>
      fragment?.target === cleanTarget &&
      fragment.path?.[0] === cleanStart &&
      fragment.path[fragment.path.length - 1] === cleanTarget &&
      cleanHopList(fragment.hops).length === fragment.path.length - 1)
    .sort((a, b) => a.length - b.length || b.savedAt - a.savedAt)[0];
  if (!exact) return null;
  const chain = {
    target: cleanTarget,
    display: cleanTarget,
    found: true,
    length: Math.max(0, exact.path.length - 1),
    path: exact.path,
    hops: cleanHopList(exact.hops),
    quality: exact.quality || routeQuality({ path: exact.path, hops: exact.hops }, { cached: 1, requests: 0, expanded: 0 }, "fast-lane"),
  };
  return pairChainShape({
    start: cleanStart,
    target: cleanTarget,
    range,
    chain,
    players: {},
    savedAt: exact.savedAt || Date.now(),
    checkedAt: Date.now(),
  }, cleanStart, cleanTarget, range);
}

async function readExactAnalyticsPair(env, start, target, range) {
  const cleanStart = cleanUsername(start);
  const cleanTarget = cleanUsername(target);
  if (!cleanStart || !cleanTarget || cleanStart === cleanTarget) return null;
  const events = normalizeAnalyticsEvents(await env.GAMES_CACHE.get(ANALYTICS_EVENTS_KEY, "json") || []);
  const candidates = events
    .filter((event) =>
      ["found", "saved"].includes(event.outcome) &&
      event.start === cleanStart &&
      event.target === cleanTarget &&
      (cleanRange(event.range) || "auto") === (cleanRange(range) || "auto") &&
      Array.isArray(event.path) &&
      event.path.length >= 2)
    .sort((a, b) => (a.path.length - b.path.length) || b.ts - a.ts)
    .slice(0, 3);
  for (const event of candidates) {
    const path = normalizePath(cleanStart, cleanTarget, event.path);
    const stats = { fetched: 0, requests: 0, cached: 0, expanded: 0 };
    const hops = await verifyPathHops(
      env,
      path,
      archiveLimitForRange(range),
      stats,
      {
        allowDeep: cleanRange(range) === "all",
        proofHops: event.hops,
      },
    );
    if (hops?.length !== path.length - 1) continue;
    const chain = {
      target: cleanTarget,
      display: cleanTarget,
      found: true,
      length: Math.max(0, path.length - 1),
      path,
      hops,
      quality: event.quality || routeQuality({ path, hops }, { cached: 2, requests: 0, expanded: 0 }, "saved"),
    };
    return pairChainShape({
      start: cleanStart,
      target: cleanTarget,
      range,
      chain,
      players: {},
      savedAt: event.ts || Date.now(),
      checkedAt: Date.now(),
    }, cleanStart, cleanTarget, range);
  }
  return null;
}

async function readStartLanePair(env, start, target, range) {
  const cleanStart = cleanUsername(start);
  const cleanTarget = cleanUsername(target);
  if (!cleanStart || !cleanTarget || cleanStart === cleanTarget) return null;
  const prefixes = await readStartLaneFragments(env, cleanStart, range);
  const exact = prefixes
    .filter((fragment) => fragment.target === cleanTarget && fragment.path[fragment.path.length - 1] === cleanTarget)
    .sort((a, b) => a.length - b.length || b.savedAt - a.savedAt)[0];
  if (exact) {
    return startLanePairShape({
      start: cleanStart,
      target: cleanTarget,
      range,
      path: exact.path,
      hops: exact.hops,
      source: "start-lane",
      savedAt: exact.savedAt,
    });
  }

  const suffixes = await readFastLaneFragments(env, cleanTarget, range);
  let best = null;
  for (const prefix of prefixes) {
    const hub = prefix.target;
    if (!hub || hub === cleanStart || hub === cleanTarget) continue;
    for (const suffix of suffixes) {
      if (suffix.path?.[0] !== hub) continue;
      const path = [...prefix.path, ...suffix.path.slice(1)];
      if (new Set(path).size !== path.length || path[0] !== cleanStart || path[path.length - 1] !== cleanTarget) continue;
      const hops = [...cleanHopList(prefix.hops), ...cleanHopList(suffix.hops)];
      if (hops.length !== path.length - 1) continue;
      const candidate = {
        start: cleanStart,
        target: cleanTarget,
        range,
        path,
        hops,
        source: "start-lane-bridge",
        savedAt: Math.max(Number(prefix.savedAt) || 0, Number(suffix.savedAt) || 0, Date.now()),
      };
      if (!best || candidate.path.length < best.path.length) best = candidate;
    }
  }
  return best ? startLanePairShape(best) : null;
}

function startLanePairShape({ start, target, range, path, hops, source, savedAt }) {
  const cleanHops = cleanHopList(hops);
  const chain = {
    target,
    display: target,
    found: true,
    length: Math.max(0, path.length - 1),
    path,
    hops: cleanHops,
    quality: routeQuality({ path, hops: cleanHops }, { cached: 2, requests: 0, expanded: 0 }, source),
  };
  return pairChainShape({
    start,
    target,
    range,
    chain,
    players: {},
    savedAt: savedAt || Date.now(),
    checkedAt: Date.now(),
  }, start, target, range);
}

async function readCachedBfsPair(env, start, target, range) {
  const cleanStart = cleanUsername(start);
  const cleanTarget = cleanUsername(target);
  if (!cleanStart || !cleanTarget || cleanStart === cleanTarget) return null;

  const archiveLimit = Math.min(6, archiveLimitForRange(range) || 6);
  const stats = { cached: 0, requests: 0, expanded: 0 };
  const deadline = Date.now() + STARTUP_CACHE_BFS_TIME_MS;
  const forwardVisited = new Map([[cleanStart, { prev: null, hopUrl: null }]]);
  const backwardVisited = new Map([[cleanTarget, { next: null, hopUrl: null }]]);
  let forwardFrontier = [cleanStart];
  let backwardFrontier = [cleanTarget];
  let depth = 0;
  let bestMeeting = null;
  let bestMeetingLength = Number.POSITIVE_INFINITY;

  const considerCachedMeeting = (candidate) => {
    const cleanCandidate = cleanUsername(candidate);
    if (!cleanCandidate) return;
    const chain = reconstructServerPath(cleanCandidate, forwardVisited, backwardVisited);
    const steps = chainStepCount(chain);
    if (steps < bestMeetingLength) {
      bestMeeting = cleanCandidate;
      bestMeetingLength = steps;
    }
  };

  const getEdges = async (username) => {
    return await readCachedEdges(env, { username, archiveLimit }, stats) || { beatenByMe: new Map(), beatMe: new Map() };
  };

  while (
    depth < SEARCH_MAX_DEPTH &&
    stats.expanded < STARTUP_CACHE_BFS_EXPANSIONS &&
    Date.now() < deadline &&
    (forwardFrontier.length || backwardFrontier.length)
  ) {
    const expandForward = forwardFrontier.length > 0 && (!backwardFrontier.length || forwardFrontier.length <= backwardFrontier.length);
    const source = uniqueUsernameList(expandForward ? forwardFrontier : backwardFrontier, STARTUP_CACHE_BFS_FRONTIER_LIMIT);
    if (!source.length) break;
    if (expandForward) forwardFrontier = [];
    else backwardFrontier = [];

    const nextFrontier = [];
    let cursor = 0;
    while (cursor < source.length && stats.expanded < STARTUP_CACHE_BFS_EXPANSIONS && Date.now() < deadline) {
      const remaining = Math.min(
        source.length - cursor,
        STARTUP_CACHE_BFS_EXPANSIONS - stats.expanded,
        SEARCH_EXPANSION_CONCURRENCY,
      );
      const batch = source.slice(cursor, cursor + remaining);
      cursor += batch.length;
      stats.expanded += batch.length;

      const edgeBatch = await runThrottled(batch.map((node) => async () => {
        try {
          return { node, edges: await withTimeout(getEdges(node), SEARCH_CACHE_EDGE_LOOKUP_TIMEOUT_MS) };
        } catch {
          return { node, edges: { beatenByMe: new Map(), beatMe: new Map() } };
        }
      }), SEARCH_EXPANSION_CONCURRENCY);

      for (const item of edgeBatch) {
        if (!item?.node || !item.edges) continue;
        const node = item.node;
        const edges = item.edges;
        if (expandForward) {
          for (const [opponent, urls] of edges.beatenByMe) {
            if (forwardVisited.has(opponent)) continue;
            forwardVisited.set(opponent, { prev: node, hopUrl: urls[0] });
            if (backwardVisited.has(opponent)) {
              considerCachedMeeting(opponent);
              continue;
            }
            if (nextFrontier.length < SEARCH_NEXT_FRONTIER_LIMIT) nextFrontier.push(opponent);
          }
        } else {
          for (const [opponent, urls] of edges.beatMe) {
            if (backwardVisited.has(opponent)) continue;
            backwardVisited.set(opponent, { next: node, hopUrl: urls[0] });
            if (forwardVisited.has(opponent)) {
              considerCachedMeeting(opponent);
              continue;
            }
            if (nextFrontier.length < SEARCH_NEXT_FRONTIER_LIMIT) nextFrontier.push(opponent);
          }
        }
      }
    }

    if (bestMeeting) {
      return cachedBfsPairShape({ start: cleanStart, target: cleanTarget, range, meeting: bestMeeting, forwardVisited, backwardVisited });
    }

    if (expandForward) forwardFrontier = nextFrontier;
    else backwardFrontier = nextFrontier;
    depth++;
  }

  return null;
}

function cachedBfsPairShape({ start, target, range, meeting, forwardVisited, backwardVisited }) {
  const chain = reconstructServerPath(meeting, forwardVisited, backwardVisited);
  if (!chain || chain.path[0] !== start || chain.path[chain.path.length - 1] !== target) return null;
  if (new Set(chain.path).size !== chain.path.length) return null;
  const hops = cleanHopList(chain.hops);
  if (hops.length !== chain.path.length - 1) return null;
  return pairChainShape({
    start,
    target,
    range,
    chain: {
      target,
      display: target,
      found: true,
      length: Math.max(0, chain.path.length - 1),
      path: chain.path,
      hops,
      quality: routeQuality({ path: chain.path, hops }, { cached: 2, requests: 0, expanded: 0 }, "cached-bfs"),
    },
    players: {},
    savedAt: Date.now(),
    checkedAt: Date.now(),
  }, start, target, range);
}

async function readGraphIndexPair(env, start, target, range) {
  const cleanStart = cleanUsername(start);
  const cleanTarget = cleanUsername(target);
  if (!cleanStart || !cleanTarget || cleanStart === cleanTarget || cleanRange(range) !== "all") return null;
  const graph = graphIndexShape(await env.GAMES_CACHE.get(GRAPH_INDEX_KEY, { type: "json" }));
  const chain = graphIndexBfs(graph, cleanStart, cleanTarget);
  if (!chain) return null;
  return pairChainShape({
    start: cleanStart,
    target: cleanTarget,
    range,
    chain: {
      target: cleanTarget,
      display: cleanTarget,
      found: true,
      length: Math.max(0, chain.path.length - 1),
      path: chain.path,
      hops: cleanHopList(chain.hops),
      quality: routeQuality(chain, { cached: 2, requests: 0, expanded: 0 }, "graph-index"),
    },
    players: {},
    savedAt: graph.updatedAt || Date.now(),
    checkedAt: Date.now(),
  }, cleanStart, cleanTarget, range);
}

function graphIndexBfs(graph, start, target) {
  const nodes = graph?.nodes;
  if (!nodes?.[start] || !nodes?.[target]) return null;
  const forwardVisited = new Map([[start, { prev: null, hopUrl: null }]]);
  const backwardVisited = new Map([[target, { next: null, hopUrl: null }]]);
  let forwardFrontier = [start];
  let backwardFrontier = [target];
  let bestMeeting = null;
  let bestMeetingLength = Number.POSITIVE_INFINITY;

  const considerGraphMeeting = (candidate) => {
    const cleanCandidate = cleanUsername(candidate);
    if (!cleanCandidate) return;
    const chain = reconstructServerPath(cleanCandidate, forwardVisited, backwardVisited);
    const steps = chainStepCount(chain);
    if (steps < bestMeetingLength) {
      bestMeeting = cleanCandidate;
      bestMeetingLength = steps;
    }
  };

  for (let depth = 0; depth < SEARCH_MAX_DEPTH; depth++) {
    const expandForward = forwardFrontier.length > 0 && (!backwardFrontier.length || forwardFrontier.length <= backwardFrontier.length);
    const frontier = expandForward ? forwardFrontier : backwardFrontier;
    if (!frontier.length) break;
    const next = [];
    for (const node of frontier.slice(0, SEARCH_FRONTIER_LIMIT * 4)) {
      const rows = expandForward ? nodes[node]?.w : nodes[node]?.l;
      for (const row of Array.isArray(rows) ? rows : []) {
        const opponent = cleanUsername(row?.[0]);
        const url = cleanUrl(row?.[1]);
        if (!opponent || !url) continue;
        if (expandForward) {
          if (forwardVisited.has(opponent)) continue;
          forwardVisited.set(opponent, { prev: node, hopUrl: url });
          if (backwardVisited.has(opponent)) {
            considerGraphMeeting(opponent);
            continue;
          }
        } else {
          if (backwardVisited.has(opponent)) continue;
          backwardVisited.set(opponent, { next: node, hopUrl: url });
          if (forwardVisited.has(opponent)) {
            considerGraphMeeting(opponent);
            continue;
          }
        }
        next.push(opponent);
        if (next.length >= SEARCH_NEXT_FRONTIER_LIMIT) break;
      }
      if (next.length >= SEARCH_NEXT_FRONTIER_LIMIT) break;
    }
    if (bestMeeting) return reconstructServerPath(bestMeeting, forwardVisited, backwardVisited);
    if (expandForward) forwardFrontier = uniqueUsernameList(next, SEARCH_NEXT_FRONTIER_LIMIT);
    else backwardFrontier = uniqueUsernameList(next, SEARCH_NEXT_FRONTIER_LIMIT);
  }
  return null;
}

async function readCachedFastLanePair(env, start, target, range) {
  const cleanStart = cleanUsername(start);
  const cleanTarget = cleanUsername(target);
  if (!cleanStart || !cleanTarget || cleanStart === cleanTarget) return null;
  const archiveLimit = Math.min(6, archiveLimitForRange(range) || 6);
  const stats = { cached: 0, requests: 0, expanded: 0 };
  const startGames = await readCachedGames(env, { username: cleanStart, archiveLimit }, stats);
  if (!startGames) return null;
  const edges = edgesFromGames(cleanStart, startGames);
  const directUrls = edges.beatenByMe.get(cleanTarget);
  if (directUrls?.length) {
    const hops = await enrichHopsFromGames([
      { from: cleanStart, to: cleanTarget, url: directUrls[0] },
    ], startGames);
    return cachedFastLanePairShape({
      start: cleanStart,
      target: cleanTarget,
      range,
      source: "direct-cached-win",
      path: [cleanStart, cleanTarget],
      hops,
      savedAt: Date.now(),
    });
  }

  const fragments = await readFastLaneFragments(env, cleanTarget, range);
  let best = null;
  for (const fragment of fragments) {
    const connector = fragment.path?.[0];
    if (!connector || connector === cleanStart || connector === cleanTarget) continue;
    const urls = edges.beatenByMe.get(connector);
    if (!urls?.length) continue;
    const firstHop = (await enrichHopsFromGames([
      { from: cleanStart, to: connector, url: urls[0] },
    ], startGames))[0];
    const tailHops = cleanHopList(fragment.hops);
    const path = [cleanStart, ...fragment.path];
    const hops = [firstHop, ...tailHops];
    if (new Set(path).size !== path.length || hops.length !== path.length - 1) continue;
    const candidate = {
      start: cleanStart,
      target: cleanTarget,
      range,
      source: "cached-fast-lane",
      path,
      hops,
      savedAt: Math.max(Number(fragment.savedAt) || 0, Date.now()),
    };
    if (!best || candidate.path.length < best.path.length) best = candidate;
  }
  return best ? cachedFastLanePairShape(best) : null;
}

function cachedFastLanePairShape({ start, target, range, source, path, hops, savedAt }) {
  const chain = {
    target,
    display: target,
    found: true,
    length: Math.max(0, path.length - 1),
    path,
    hops: cleanHopList(hops),
    quality: routeQuality({ path, hops }, { cached: 2, requests: 0, expanded: 0 }, source),
  };
  return pairChainShape({
    start,
    target,
    range,
    chain,
    players: {},
    savedAt: savedAt || Date.now(),
    checkedAt: Date.now(),
  }, start, target, range);
}

async function readFastLaneFragmentsForKey(env, key) {
  const record = await env.GAMES_CACHE.get(key, { type: "json", cacheTtl: 60 });
  const fragments = Array.isArray(record?.fragments) ? record.fragments : [];
  return fragments.map(fastLaneFragmentShape).filter(Boolean);
}

function fastLaneKey(target, range) {
  return `fastlane:v2:${cleanRange(range) || "auto"}:${cleanUsername(target)}`;
}

function startLaneKey(start, range) {
  return `startlane:v2:${cleanRange(range) || "auto"}:${cleanUsername(start)}`;
}

function fastLaneFragmentShape(value) {
  if (!value || typeof value !== "object") return null;
  const target = cleanUsername(value.target);
  const path = Array.isArray(value.path)
    ? value.path.slice(0, MAX_CHAIN_NODES).map(cleanUsername).filter(Boolean)
    : [];
  const hops = cleanHopList(value.hops);
  if (!target || path.length < 2 || path[path.length - 1] !== target || hops.length !== path.length - 1) return null;
  return {
    target,
    range: cleanRange(value.range) || "auto",
    path,
    hops,
    length: Math.max(0, path.length - 1),
    quality: qualityShape(value.quality),
    savedAt: Number.isFinite(value.savedAt) ? value.savedAt : Date.now(),
  };
}

function pairChainKey(start, target, range) {
  return `search:pair:v2:${cleanUsername(start)}:${cleanUsername(target)}:${cleanRange(range) || "auto"}`;
}

function pairChainShape(record, start, target, range) {
  if (!record || typeof record !== "object") return null;
  const trusted=record.verificationVersion==='server-game-proofs-v1';
  const chain = chainShape(record.chain, target, trusted && Array.isArray(record.chain?.path) ? record.chain.path.length : MAX_CHAIN_NODES);
  if (!chain?.found || !Array.isArray(chain.path) || chain.path.length < 2) return null;
  const normalizedStart = cleanUsername(start || record.start);
  const normalizedTarget = cleanUsername(target || record.target || chain.target);
  const normalizedRange = cleanRange(range || record.range) || "auto";
  const path = trusted ? chain.path : normalizePath(normalizedStart, normalizedTarget, chain.path);
  const hops = Array.isArray(chain.hops)
    ? chain.hops.filter((hop) => hop.from && hop.to && path.includes(hop.from) && path.includes(hop.to))
    : [];
  if (!normalizedStart || !normalizedTarget || path[0] !== normalizedStart || path[path.length - 1] !== normalizedTarget) {
    return null;
  }
  return {
    start: normalizedStart,
    target: normalizedTarget,
    range: normalizedRange,
    chain: {
      ...chain,
      target: normalizedTarget,
      length: Math.max(0, path.length - 1),
      path,
      hops: hops.length === path.length - 1 ? hops : chain.hops,
    },
    players: record.players && typeof record.players === "object" ? record.players : {},
    savedAt: Number.isFinite(record.savedAt) ? record.savedAt : Date.now(),
    checkedAt: Number.isFinite(record.checkedAt) ? record.checkedAt : null,
    verifiedAt: Number.isFinite(record.verifiedAt) ? record.verifiedAt : null,
    verificationVersion: record.verificationVersion === 'server-game-proofs-v1' ? record.verificationVersion : '',
  };
}

function chainShape(rawChain, target, maxNodes=MAX_CHAIN_NODES) {
  if (!rawChain || typeof rawChain !== "object") return null;
  const normalizedTarget = cleanUsername(rawChain.target || target);
  const path = Array.isArray(rawChain.path)
    ? rawChain.path.slice(0, maxNodes).map(cleanUsername).filter(Boolean)
    : [];
  const hops = cleanHopList(rawChain.hops, Math.max(0,maxNodes-1));
  return {
    target: normalizedTarget,
    display: String(rawChain.display || normalizedTarget).slice(0, 80),
    found: Boolean(rawChain.found),
    length: Number.isFinite(rawChain.length)
      ? Math.max(0, Math.min(maxNodes - 1, rawChain.length))
      : Math.max(0, path.length - 1),
    path,
    hops,
    quality: qualityShape(rawChain.quality),
  };
}

function searchJobShape(job) {
  if (!job || typeof job !== "object") return null;
  if (job.policyVersion != null && job.policyVersion !== SEARCH_POLICY_VERSION) return null;
  if (job.generation != null && !validSearchGeneration(job.generation)) return null;
  const id = cleanAnalyticsId(job.id);
  const start = cleanUsername(job.start);
  const target = cleanUsername(job.target);
  if (!id || !start || !target || start === target) return null;
  const status = ["queued", "running", "found", "not_found", "timeout", "failed", "expired"].includes(job.status)
    ? job.status
    : "queued";
  const stats = job.stats && typeof job.stats === "object" ? job.stats : {};
  const chain = job.chain && typeof job.chain === "object"
    ? {
        target: cleanUsername(job.chain.target || target),
        display: String(job.chain.display || job.chain.target || target).slice(0, 80),
        found: Boolean(job.chain.found),
        length: Number.isFinite(job.chain.length)
          ? Math.max(0, job.chain.length)
          : null,
        path: Array.isArray(job.chain.path)
          ? job.chain.path.map(cleanUsername).filter(Boolean)
          : [],
        hops: cleanHopList(job.chain.hops, Array.isArray(job.chain.hops)?job.chain.hops.length:0),
        quality: qualityShape(job.chain.quality),
      }
    : null;
  const players = job.players && typeof job.players === "object" ? job.players : {};
  return boundSearchRun({
    id,
    policyVersion: SEARCH_POLICY_VERSION,
    ...(job.generation ? {generation: job.generation} : {}),
    start,
    target,
    range: cleanRange(job.range) || "auto",
    depth: Number.isFinite(job.depth) ? Math.max(1, Math.min(SEARCH_MAX_DEPTH, job.depth)) : SEARCH_MAX_DEPTH,
    status,
    outcome: analyticsOutcomeFilter(job.outcome) || statusToOutcome(status),
    progress: String(job.progress || "").slice(0, 180),
    error: String(job.error || "").slice(0, 240),
    ...([start, target].includes(cleanUsername(job.missingPlayer)) ? { missingPlayer: cleanUsername(job.missingPlayer) } : {}),
    stats: {
      fetched: cleanNonNegativeNumber(stats.fetched, 100000) || 0,
      requests: cleanNonNegativeNumber(stats.requests, 100000) || 0,
      cached: cleanNonNegativeNumber(stats.cached, 100000) || 0,
      expanded: cleanNonNegativeNumber(stats.expanded, 100000) || 0,
    },
    chain,
    players,
    createdAt: Number.isFinite(job.createdAt) ? job.createdAt : Date.now(),
    startedAt: Number.isFinite(job.startedAt) ? job.startedAt : null,
    updatedAt: Number.isFinite(job.updatedAt) ? job.updatedAt : Date.now(),
    processingUntil: Number.isFinite(job.processingUntil) ? Math.max(0, job.processingUntil) : 0,
    processingToken: cleanAnalyticsId(job.processingToken),
    shortestVerified: Boolean(job.shortestVerified || job.search?.shortestVerified),
    refreshCached: Boolean(job.refreshCached),
    cachedAt: Number.isFinite(job.cachedAt) ? job.cachedAt : null,
    durationMs: cleanNonNegativeNumber(job.durationMs, 10 * 60 * 1000),
    searchInitialized: Boolean(job.search && typeof job.search === "object"),
    search: searchStateShape(job.search, start, target),
    runControl: job.runControl,
  });
}

function publicSearchJob(job) {
  const shaped = searchJobShape(job);
  if (!shaped) return null;
  return {
    id: shaped.id,
    policyVersion: shaped.policyVersion,
    ...(shaped.generation ? {generation: shaped.generation} : {}),
    start: shaped.start,
    target: shaped.target,
    range: shaped.range,
    status: shaped.status,
    outcome: shaped.outcome,
    progress: shaped.search?.incomplete
      ? `${shaped.progress.slice(0, 135)} Some game history was not fully checked.`
      : shaped.progress,
    error: shaped.error,
    ...(shaped.missingPlayer ? { missingPlayer: shaped.missingPlayer } : {}),
    stats: shaped.stats,
    chain: shaped.chain,
    players: shaped.players,
    shortestVerified: shaped.shortestVerified,
    incomplete: Boolean(shaped.search?.incomplete),
    refreshCached: shaped.refreshCached,
    cachedAt: shaped.cachedAt,
    createdAt: shaped.createdAt,
    updatedAt: shaped.updatedAt,
    durationMs: shaped.durationMs,
    runControl: shaped.runControl,
    quality: shaped.chain?.quality || null,
  };
}

function publicSearchJobShape(job) {
  if (!job || typeof job !== "object" || job.policyVersion !== SEARCH_POLICY_VERSION) return null;
  if (job.generation != null && !validSearchGeneration(job.generation)) return null;
  const id = cleanAnalyticsId(job.id);
  const start = cleanUsername(job.start);
  const target = cleanUsername(job.target);
  if (!id || !start || !target) return null;
  const stats = job.stats && typeof job.stats === "object" ? job.stats : {};
  return boundSearchRun({
    id,
    policyVersion: SEARCH_POLICY_VERSION,
    ...(job.generation ? {generation: job.generation} : {}),
    start,
    target,
    range: cleanRange(job.range) || "auto",
    status: isActiveSearchStatus(job.status) || ["found", "not_found", "timeout", "failed", "expired"].includes(job.status)
      ? job.status
      : "running",
    outcome: analyticsOutcomeFilter(job.outcome) || statusToOutcome(job.status),
    progress: String(job.progress || "").slice(0, 180),
    error: String(job.error || "").slice(0, 240),
    ...([start, target].includes(cleanUsername(job.missingPlayer)) ? { missingPlayer: cleanUsername(job.missingPlayer) } : {}),
    stats: {
      fetched: cleanNonNegativeNumber(stats.fetched, 100000) || 0,
      requests: cleanNonNegativeNumber(stats.requests, 100000) || 0,
      cached: cleanNonNegativeNumber(stats.cached, 100000) || 0,
      expanded: cleanNonNegativeNumber(stats.expanded, 100000) || 0,
    },
    chain: job.chain && typeof job.chain === "object" ? publicSearchJob({ ...job, start, target }).chain : null,
    players: job.players && typeof job.players === "object" ? job.players : {},
    shortestVerified: Boolean(job.shortestVerified || job.search?.shortestVerified),
    incomplete: Boolean(job.incomplete || job.search?.incomplete),
    refreshCached: Boolean(job.refreshCached),
    cachedAt: Number.isFinite(job.cachedAt) ? job.cachedAt : null,
    createdAt: Number.isFinite(job.createdAt) ? job.createdAt : Date.now(),
    updatedAt: Number.isFinite(job.updatedAt) ? job.updatedAt : Date.now(),
    durationMs: cleanNonNegativeNumber(job.durationMs, 10 * 60 * 1000),
    quality: qualityShape(job.quality) || qualityShape(job.chain?.quality),
    runControl: job.runControl,
  });
}

function cleanHopList(value, maxHops=MAX_CHAIN_NODES-1) {
  return Array.isArray(value) ? value.slice(0, maxHops).map((hop) => ({
    from: cleanUsername(hop?.from),
    to: cleanUsername(hop?.to),
    url: cleanUrl(hop?.url),
    timeClass: String(hop?.timeClass || "").slice(0, 20),
    endTime: cleanProofTimestamp(hop?.endTime),
    result: String(hop?.result || "").slice(0, 20),
    color: ["white", "black"].includes(String(hop?.color || "").toLowerCase()) ? String(hop.color).toLowerCase() : "",
    opening: String(hop?.opening || "").slice(0, 90),
  })).filter((hop) => hop.from && hop.to && hop.url) : [];
}

function routeQuality(chain, stats = {}, source = "fresh-search") {
  const steps = chainStepCount(chain);
  const hops = cleanHopList(chain?.hops);
  const requests = cleanNonNegativeNumber(stats?.requests, 100000) || 0;
  const cached = cleanNonNegativeNumber(stats?.cached, 100000) || 0;
  const proofs = hops.filter((hop) => hop.url).length;
  const datedProofs = hops.filter((hop) => cleanProofTimestamp(hop.endTime)).length;
  const newest = hops.reduce((max, hop) => Math.max(max, cleanProofTimestamp(hop.endTime) || 0), 0);
  const ageDays = newest ? Math.max(0, Math.round((Date.now() / 1000 - newest) / 86400)) : null;
  let score = 100;
  score -= Math.max(0, steps - 1) * 7;
  score -= Math.min(18, Math.floor(requests / 25));
  score += Math.min(8, Math.floor(cached / 20));
  if (proofs < Math.max(0, steps)) score -= 18;
  if (datedProofs < proofs) score -= 6;
  if (source === "saved" || source === "fast-lane") score += 3;
  if (Number.isFinite(ageDays)) score -= Math.min(18, Math.floor(ageDays / 45));
  score = Math.max(0, Math.min(100, Math.round(score)));
  return {
    score,
    label: qualityLabel(score),
    source: String(source || "fresh-search").slice(0, 32),
    proofs,
    ageDays,
  };
}

function qualityLabel(score) {
  if (score >= 86) return "Excellent";
  if (score >= 72) return "Strong";
  if (score >= 56) return "Good";
  return "Needs fresher proof";
}

function qualityShape(value) {
  if (!value || typeof value !== "object") return null;
  const score = cleanNonNegativeNumber(value.score, 100);
  if (!Number.isFinite(score)) return null;
  return {
    score,
    label: ["Excellent", "Strong", "Good", "Needs fresher proof"].includes(value.label)
      ? value.label
      : qualityLabel(score),
    source: String(value.source || "").slice(0, 32),
    proofs: cleanNonNegativeNumber(value.proofs, 20),
    ageDays: cleanNonNegativeNumber(value.ageDays, 100000),
  };
}

function isActiveSearchStatus(status) {
  return status === "queued" || status === "running";
}

function initialSearchState(start, target) {
  return {
    profileChecked: false,
    fastLaneChecked: false,
    depth: 0,
    forwardVisited: { [start]: { prev: "", hopUrl: "" } },
    backwardVisited: { [target]: { next: "", hopUrl: "" } },
    forwardFrontier: [start],
    backwardFrontier: [target],
    activeSide: "",
    activeFrontier: [],
    activeCursor: 0,
    activeNextFrontier: [],
    bestMeeting: "",
    bestMeetingLength: 0,
    stalledChunks: 0,
    incomplete: false,
    historyRetryNodes: [],
  };
}

function searchStateShape(state, start, target) {
  const base = initialSearchState(start, target);
  if (!state || typeof state !== "object") return base;
  const forwardVisited = cleanVisitedObject(state.forwardVisited, "forward");
  const backwardVisited = cleanVisitedObject(state.backwardVisited, "backward");
  if (!forwardVisited[start]) forwardVisited[start] = { prev: "", hopUrl: "" };
  if (!backwardVisited[target]) backwardVisited[target] = { next: "", hopUrl: "" };
  const activeSide = ["forward", "backward"].includes(state.activeSide) ? state.activeSide : "";
  const pendingHistoryNodes = new Set(activeSide ? cleanUsernameList(state.activeFrontier, SEARCH_FRONTIER_LIMIT)
    .slice(cleanNonNegativeNumber(state.activeCursor, SEARCH_FRONTIER_LIMIT) || 0) : []);
  return {
    profileChecked: Boolean(state.profileChecked),
    fastLaneChecked: Boolean(state.fastLaneChecked),
    depth: cleanNonNegativeNumber(state.depth, SEARCH_MAX_DEPTH + 1) || 0,
    forwardVisited,
    backwardVisited,
    forwardFrontier: cleanUsernameList(state.forwardFrontier, SEARCH_NEXT_FRONTIER_LIMIT),
    backwardFrontier: cleanUsernameList(state.backwardFrontier, SEARCH_NEXT_FRONTIER_LIMIT),
    activeSide,
    activeFrontier: activeSide ? cleanUsernameList(state.activeFrontier, SEARCH_FRONTIER_LIMIT) : [],
    activeCursor: cleanNonNegativeNumber(state.activeCursor, SEARCH_FRONTIER_LIMIT) || 0,
    activeNextFrontier: activeSide ? cleanUsernameList(state.activeNextFrontier, SEARCH_NEXT_FRONTIER_LIMIT) : [],
    bestMeeting: activeSide ? cleanUsername(state.bestMeeting) : "",
    bestMeetingLength: activeSide ? cleanNonNegativeNumber(state.bestMeetingLength, SEARCH_MAX_DEPTH * 2 + 2) || 0 : 0,
    stalledChunks: cleanNonNegativeNumber(state.stalledChunks, 100000) || 0,
    pagedSearch: Boolean(state.pagedSearch),
    pagedSearchRequested: Boolean(state.pagedSearchRequested),
    pagedStartedAt: Number.isFinite(state.pagedStartedAt)?state.pagedStartedAt:0,
    pagedVersion: cleanNonNegativeNumber(state.pagedVersion, Number.MAX_SAFE_INTEGER) || 0,
    pagedStartNegativeComplete: state.pagedStartNegativeComplete===true,
    pagedRootExpiresAt: Number.isFinite(state.pagedRootExpiresAt)?state.pagedRootExpiresAt:0,
    pagedExpansionBase: cleanNonNegativeNumber(state.pagedExpansionBase, Number.MAX_SAFE_INTEGER) || 0,
    incomplete: Boolean(state.incomplete),
    historyRetryNodes: cleanUsernameList(state.historyRetryNodes, SEARCH_FRONTIER_LIMIT)
      .filter(node => pendingHistoryNodes.has(node)),
    sinceMonth: validSinceMonth(state.sinceMonth) ? state.sinceMonth : null,
    ...(state.twoHopInputReady === true ? {twoHopInputReady:true} : {}),
    shortestVerified: Boolean(state.shortestVerified),
  };
}

function searchProgressMarker(search, stats) {
  return [
    Number(stats?.expanded || 0),
    Number(stats?.cached || 0),
    Number(stats?.requests || 0),
    Number(search?.depth || 0),
    String(search?.activeSide || ""),
    Number(search?.activeCursor || 0),
    Array.isArray(search?.forwardFrontier) ? search.forwardFrontier.length : 0,
    Array.isArray(search?.backwardFrontier) ? search.backwardFrontier.length : 0,
    Array.isArray(search?.activeFrontier) ? search.activeFrontier.length : 0,
    Array.isArray(search?.activeNextFrontier) ? search.activeNextFrontier.length : 0,
    String(search?.sinceMonth || ""),
    Number(search?.stalledChunks || 0),
    Number(search?.pagedVersion || 0),
  ].join("|");
}

function cleanUsernameList(value, max) {
  if (!Array.isArray(value)) return [];
  return uniqueUsernameList(value.map(cleanUsername).filter(Boolean), max);
}

function uniqueUsernameList(value, max) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(value) ? value : []) {
    const username = cleanUsername(item);
    if (!username || seen.has(username)) continue;
    seen.add(username);
    out.push(username);
    if (out.length >= max) break;
  }
  return out;
}

function cleanVisitedObject(value, side) {
  const out = {};
  if (!value || typeof value !== "object") return out;
  for (const [rawUsername, rawInfo] of Object.entries(value)) {
    const username = cleanUsername(rawUsername);
    if (!username) continue;
    const info = rawInfo && typeof rawInfo === "object" ? rawInfo : {};
    out[username] = side === "forward"
      ? {
          prev: cleanUsername(info.prev),
          hopUrl: cleanUrl(info.hopUrl),
        }
      : {
          next: cleanUsername(info.next),
          hopUrl: cleanUrl(info.hopUrl),
        };
    if (Object.keys(out).length >= SEARCH_VISITED_LIMIT) break;
  }
  return out;
}

function visitedObjectToMap(value) {
  const map = new Map();
  for (const [username, info] of Object.entries(value || {})) {
    map.set(username, { ...info });
  }
  return map;
}

function visitedMapToObject(map) {
  const out = {};
  for (const [username, info] of map.entries()) {
    const key = cleanUsername(username);
    if (!key) continue;
    out[key] = {
      prev: cleanUsername(info?.prev),
      next: cleanUsername(info?.next),
      hopUrl: cleanUrl(info?.hopUrl),
    };
    if (Object.keys(out).length >= SEARCH_VISITED_LIMIT) break;
  }
  return out;
}

function searchJobAnalyticsEvent(job) {
  const shaped = searchJobShape(job);
  if (!shaped) return null;
  return {
    id: shaped.id,
    jobId: shaped.id,
    ts: Date.now(),
    outcome: shaped.outcome,
    start: shaped.start,
    target: shaped.target,
    depth: shaped.depth,
    range: shaped.range,
    length: shaped.chain?.length ?? null,
    steps: Array.isArray(shaped.chain?.path) && shaped.chain.path.length >= 2
      ? shaped.chain.path.length - 1
      : null,
    path: Array.isArray(shaped.chain?.path) ? shaped.chain.path : [],
    hops: cleanHopList(shaped.chain?.hops),
    durationMs: shaped.durationMs,
    expanded: shaped.stats.expanded,
    requests: shaped.stats.requests,
    cached: shaped.stats.cached,
    error: shaped.error,

    quality: shaped.chain?.quality || null,
    country: "",
    device: "server",
  };
}

function statusToOutcome(status) {
  if (status === "found") return "found";
  if (status === "not_found") return "not_found";
  if (status === "timeout") return "timeout";
  if (status === "failed") return "error";
  return "started";
}

function analyticsEventShape(body, request) {
  const start = cleanUsername(body?.start);
  const target = cleanUsername(body?.target);
  if (!start || !target || start === target) return null;
  const id = cleanAnalyticsId(body?.searchId || body?.id) || crypto.randomUUID();

  const rawPath = Array.isArray(body?.path)
    ? body.path.slice(0, MAX_CHAIN_NODES).map(cleanUsername).filter(Boolean)
    : [];
  const path = rawPath.length >= 2 ? normalizePath(start, target, rawPath) : [];
  const rawDepth = parseInt(body?.depth, 10);
  const rawSteps = parseInt(body?.steps, 10);
  const rawLength = parseInt(body?.length, 10);
  const steps = path.length >= 2
    ? path.length - 1
    : Number.isFinite(rawSteps)
      ? Math.max(0, Math.min(MAX_CHAIN_NODES - 1, rawSteps))
      : null;
  const length = path.length >= 2
    ? connectionCount(path, rawLength)
    : Number.isFinite(rawLength)
      ? Math.max(0, Math.min(MAX_CHAIN_NODES - 2, rawLength))
      : null;
  const hops = cleanHopList(body?.hops);

  return {
    id,
    ts: Date.now(),
    outcome: analyticsOutcome(body?.outcome),
    start,
    target,
    depth: Number.isFinite(rawDepth) ? Math.max(1, Math.min(5, rawDepth)) : null,
    range: cleanRange(body?.range),
    length,
    steps,
    path,
    hops: hops.length === path.length - 1 ? hops : [],
    jobId: cleanAnalyticsId(body?.jobId || body?.searchId || body?.id),
    durationMs: cleanNonNegativeNumber(body?.durationMs, 10 * 60 * 1000),
    expanded: cleanNonNegativeNumber(body?.expanded, 100000),
    requests: cleanNonNegativeNumber(body?.requests, 100000),
    cached: cleanNonNegativeNumber(body?.cached, 100000),
    error: String(body?.error || "").slice(0, 240),
    quality: qualityShape(body?.quality),
    country: cleanCountry(request.cf?.country),
    device: deviceLabel(request.headers.get("User-Agent") || ""),
  };
}

function normalizeAnalyticsEvents(events) {
  if (!Array.isArray(events)) return [];
  return events
    .map((event) => {
      const start = cleanUsername(event?.start);
      const target = cleanUsername(event?.target);
      if (!start || !target || start === target) return null;
      const path = Array.isArray(event.path)
        ? event.path.slice(0, MAX_CHAIN_NODES).map(cleanUsername).filter(Boolean)
        : [];
      const normalizedPath = path.length >= 2 ? normalizePath(start, target, path) : [];
      const hops = cleanHopList(event.hops);
      return {
        id: cleanAnalyticsId(event.id) || crypto.randomUUID(),
        ts: Number.isFinite(event.ts) ? event.ts : Date.now(),
        firstTs: Number.isFinite(event.firstTs) ? event.firstTs : null,
        outcome: analyticsOutcome(event.outcome),
        start,
        target,
        depth: Number.isFinite(event.depth) ? Math.max(1, Math.min(5, event.depth)) : null,
        range: cleanRange(event.range),
        length: Number.isFinite(event.length)
          ? Math.max(0, Math.min(MAX_CHAIN_NODES - 2, event.length))
          : null,
        steps: Number.isFinite(event.steps)
          ? Math.max(0, Math.min(MAX_CHAIN_NODES - 1, event.steps))
          : null,
        path: normalizedPath,
        hops: hops.length === normalizedPath.length - 1 ? hops : [],
        jobId: cleanAnalyticsId(event.jobId) || "",
        durationMs: cleanNonNegativeNumber(event.durationMs, 10 * 60 * 1000),
        expanded: cleanNonNegativeNumber(event.expanded, 100000),
        requests: cleanNonNegativeNumber(event.requests, 100000),
        cached: cleanNonNegativeNumber(event.cached, 100000),
        error: String(event.error || "").slice(0, 240),
        quality: qualityShape(event.quality),
        country: cleanCountry(event.country),
        device: deviceLabel(event.device || ""),
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.ts - a.ts)
    .slice(0, MAX_ANALYTICS_EVENTS);
}

function cleanAnalyticsId(value) {
  const clean = String(value || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80);
  return clean.length >= 8 ? clean : "";
}

function analyticsOutcome(value) {
  const clean = String(value || "started").toLowerCase().replace(/-/g, "_");
  return ["started", "saved", "found", "not_found", "timeout", "error"].includes(clean)
    ? clean
    : "started";
}

function analyticsOutcomeFilter(value) {
  const clean = String(value || "").toLowerCase().replace(/-/g, "_");
  return ["started", "saved", "found", "not_found", "timeout", "error"].includes(clean)
    ? clean
    : "";
}

function cleanNonNegativeNumber(value, max) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.min(max, Math.round(number))) : null;
}

function cleanProofTimestamp(value) {
  const seconds = cleanNonNegativeNumber(value, 4102444800);
  return Number.isFinite(seconds) && seconds >= 1167609600 ? seconds : null;
}

function cleanRange(value) {
  const clean = String(value || "").toLowerCase().trim().replace(/[^a-z0-9_-]/g, "");
  return ["auto", "instant", "6", "12", "all"].includes(clean) ? clean : "";
}

function cleanLeaderboardCategory(value) {
  const clean = String(value || "connectors").toLowerCase().trim().replace(/[^a-z_]/g, "");
  return ["connectors", "fastest", "top_targets", "searched", "recent"].includes(clean)
    ? clean
    : "connectors";
}

function isBlockedUsername(username) {
  return BLOCKED_USERNAMES.has(cleanUsername(username));
}

function pathHasBlockedUser(path) {
  return Array.isArray(path) && path.some(isBlockedUsername);
}

function cleanTimestampMs(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  const ms = number < 10000000000 ? number * 1000 : number;
  return ms > 0 && ms < 4102444800000 ? Math.round(ms) : null;
}

function cleanCountry(value) {
  const clean = String(value || "").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 2);
  return /^[A-Z]{2}$/.test(clean) ? clean : "";
}

function cleanUrl(value) {
  const text = String(value || "").trim();
  return /^https:\/\/www\.chess\.com\/game\//i.test(text) ? text.slice(0, 240) : "";
}

function cleanHttpUrl(value) {
  const text = String(value || "").trim();
  return /^https?:\/\//i.test(text) ? text.slice(0, 300) : "";
}

function cleanShareId(value) {
  const clean = String(value || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
  return clean.length >= 8 ? clean : "";
}

function countryFromProfile(value) {
  const text = String(value || "");
  return text.includes("/") ? text.split("/").pop() : text;
}

function base64UrlBytes(bytes) {
  let binary = "";
  bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function deviceLabel(value) {
  const text = String(value || "").toLowerCase();
  if (!text) return "";
  if (text.includes("tablet") || text.includes("ipad")) return "tablet";
  if (text.includes("mobi") || text.includes("iphone") || text.includes("android")) return "mobile";
  if (["desktop", "mobile", "tablet", "server"].includes(text)) return text;
  return "desktop";
}

function ownerAuthorized(request, env) {
  const expected = String(env.OWNER_CODE || "");
  const provided = String(request.headers.get("X-Owner-Code") || "");
  return Boolean(expected) && safeEqual(provided, expected);
}

function safeEqual(leftValue, rightValue) {
  const left = String(leftValue || "");
  const right = String(rightValue || "");
  const max = Math.max(left.length, right.length, 1);
  let diff = left.length ^ right.length;
  for (let i = 0; i < max; i++) {
    diff |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function parseGameCacheKey(key) {
  const normalized = key.toLowerCase();
  const allMatch = normalized.match(/^([a-z0-9_-]{2,50}):all$/);
  if (allMatch) return { username: allMatch[1], archiveLimit: Infinity };
  const match = normalized.match(/^([a-z0-9_-]{2,50}):recent:(\d{1,2})$/);
  if (!match) return null;
  const archiveLimit = Math.max(1, Math.min(12, Number(match[2])));
  return { username: match[1], archiveLimit };
}

function archiveProviderTTL(response) {
  const policy = response.headers.get("Cache-Control") || "";
  if (/(?:^|,)\s*(?:no-store|no-cache|private)\b/i.test(policy)) return 0;
  const match = policy.match(/(?:^|,)\s*max-age\s*=\s*"?(\d+)"?/i);
  const ageText = response.headers.get("Age");
  if (!match || (ageText && !/^\d+$/.test(ageText))) return 0;
  return Math.min(TTL_SECONDS, Math.max(0, Number(match[1]) - Number(ageText || 0)));
}

// Archive coverage travels with cached rows without changing their public JSON.
function attachArchiveCoverage(value, coverage) {
  if (coverage) Object.defineProperty(value, 'archiveCoverage', {
    value: { sinceMonth: coverage.sinceMonth, expiresAt: coverage.expiresAt,
      ...(Number.isFinite(coverage.observedAt)?{observedAt:coverage.observedAt}:{}),
      ...(typeof coverage.indexDigest==='string'?{indexDigest:coverage.indexDigest}:{}),
      ...(coverage.negativeComplete===true?{negativeComplete:true}:{}) },
    enumerable: false, configurable: true,
  });
  return value;
}
function validSinceMonth(value) { return typeof value === 'string' && /^\d{4}\/(?:0[1-9]|1[0-2])$/.test(value); }
function selectSharedArchives(archives, sinceMonth, archiveLimit) {
  if (sinceMonth != null) {
    if (!validSinceMonth(sinceMonth)) throw new Error('Invalid shared archive window');
    return archives.filter(url => archiveMonthFromUrl(url) >= sinceMonth);
  }
  return Number.isFinite(archiveLimit) ? archives.slice(-archiveLimit) : archives;
}
async function readArchiveList(env, username, {signal = null, metrics = null, minObservedAt = 0} = {}) {
  const check = () => { if (signal?.aborted) throw abortSignalError(signal); };
  check();
  const key = `archives:fetch:v1:${username}`;
  let record = env ? await env.GAMES_CACHE.get(key,{type:'json',cacheTtl:60}).catch(() => null) : null;
  check();
  if (record?.schema === 1 && Number.isFinite(record.ts) && record.ts <= Date.now() &&
      record.ts>=Number(minObservedAt||0) &&
      Date.now()-record.ts < ARCHIVE_LIST_CACHE_TTL_SECONDS*1000 && Array.isArray(record.archives) &&
      record.archives.every((url,index) => validArchiveURL(url,username) &&
        (!index || archiveMonthFromUrl(url) >= archiveMonthFromUrl(record.archives[index-1])))) return record;
  let data, observedAt;
  try {
    const url=`${CHESS_API}${username}/games/archives`;
    const envelope=await shareArchiveFetch(env?.GAMES_CACHE,url,async sharedSignal=>{
      const data=await fetchJSON(url,{signal:sharedSignal,metrics,cooldownKV:env?.GAMES_CACHE}),observedAt=Date.now();
      return{data,observedAt,reuseUntil:observedAt+ARCHIVE_LIST_CACHE_TTL_SECONDS*1000};
    },{signal,reuseCompleted:!minObservedAt});
    data=envelope.data;observedAt=envelope.observedAt;
  }
  catch(error) { if (!isMissingArchivesError(error)) throw error; return {schema:1,ts:Date.now(),archives:[],missing:true}; }
  check();
  if (!Array.isArray(data.archives) || !data.archives.every(url => validArchiveURL(url,username))) throw new Error('Invalid archive list');
  // Chess.com lists oldest first. Reject disorder rather than selecting a wrong
  // last-N boundary; preserve original ordering/duplicates in valid lists.
  if (data.archives.some((url,index) => index && archiveMonthFromUrl(url) < archiveMonthFromUrl(data.archives[index-1]))) throw new Error('Unordered archive list');
  record = {schema:1,ts:observedAt,archives:data.archives};
  if (env) await env.GAMES_CACHE.put(key,JSON.stringify(record),{expirationTtl:ARCHIVE_LIST_CACHE_TTL_SECONDS}).catch(() => {});
  check(); return record;
}
async function sharedSinceMonth(env, start, target, range, options = {}) {
  if (range === 'all' || range === 'auto') return '0000/01';
  const count = archiveLimitForRange(range);
  const lists = await Promise.all([readArchiveList(env,start,options),readArchiveList(env,target,options)]);
  const oldest = lists.flatMap(list => list.archives.slice(-count).map(archiveMonthFromUrl)).sort();
  // Empty endpoint lists add no games; sentinel remains a consistent graph.
  return oldest[0] || '0000/01';
}
async function archiveIndexDigest(list,sinceMonth,archiveLimit) {
  return certificateDigest('archive-index:v1:'+JSON.stringify(selectSharedArchives(list.archives,sinceMonth,archiveLimit)));
}
function sharedWindowCacheKey(parsed) {
  if (!validSinceMonth(parsed.sinceMonth)) throw new Error('Missing shared archive window');
  return `${parsed.username}:since:${parsed.sinceMonth}`;
}
function sharedCoverageFresh(record, parsed) {
  return record?.coverage?.sinceMonth === parsed.sinceMonth && validSinceMonth(parsed.sinceMonth) &&
    Number.isFinite(record.coverage.expiresAt) && record.coverage.expiresAt > Date.now() &&
    (!parsed.requireNegativeProof || (record.coverage.negativeComplete===true &&
      typeof parsed.indexDigest==='string' && record.coverage.indexDigest===parsed.indexDigest));
}
export class DirectWinFound extends Error {
  constructor(game) {
    super('Verified direct win found in completed monthly archive');
    this.name = 'DirectWinFound';
    this.game = JSON.parse(JSON.stringify(game));
  }
}
function directArchiveWinGame(games, username, directTarget) {
  if (!directTarget || cleanUsername(directTarget) !== directTarget || directTarget === username) return;
  const game = games.find(game => {
    const wins = (game.white === username && game.black === directTarget && game.whiteResult === 'win') ||
      (game.black === username && game.white === directTarget && game.blackResult === 'win');
    const match = typeof game.url === 'string' && game.url.match(/^https:\/\/www\.chess\.com\/game\/live\/([1-9]\d*)$/i);
    return wins && game.timeClass !== 'daily' && match && Number.isSafeInteger(Number(match[1]));
  });
  return game;
}
function checkDirectArchiveWin(games, username, directTarget) {
  const game = directArchiveWinGame(games, username, directTarget);
  if (game) throw new DirectWinFound(game);
}
async function fetchGames({ username, archiveLimit, signal = null, metrics = null, sinceMonth = null, onCoverage = null, directTarget = null, collectGames = true, onGames = null, requireNegativeProof = false, forceFresh = false, minIndexObservedAt = 0, revalidatedArchiveList = null, [INTERNAL_TWO_HOP]: certificateHooks = null, [INTERNAL_ALLOW_PARTIAL_HISTORY]: onIncomplete = null, [INTERNAL_MONTH_HISTORY]: monthHistory = null }, env = null) {
  let incomplete = false, negativeComplete=true;
  if(requireNegativeProof)monthHistory=null;
  const checkAbort = () => { if (signal?.aborted) throw abortSignalError(signal); };
  const optionalCertificateHook = async (name, ...args) => {
    if (!certificateHooks) return;
    try { await certificateHooks[name](...args); }
    catch (error) {
      checkAbort();
      if (error instanceof TwoHopWitness) throw error;
      // Optional evidence must never discard a successful ordinary traversal.
      // Every hook is awaited before disabling it; no rejected task is detached.
      certificateHooks = null;
    }
  };
  checkAbort();
  const list = revalidatedArchiveList || await readArchiveList(env, username, { signal, metrics,
    minObservedAt:requireNegativeProof?minIndexObservedAt:0 });
  if(requireNegativeProof&&list.missing)negativeComplete=false;
  checkAbort();
  const directScan = Boolean(directTarget && cleanUsername(directTarget) === directTarget && directTarget !== username);
  const selected = [...selectSharedArchives(list.archives, sinceMonth, archiveLimit)];
  const newestFirst = directScan || collectGames === false;
  if (newestFirst) selected.reverse();
  if (certificateHooks) await optionalCertificateHook('begin',list,selected);
  // An optional storage failure must never change provider/retry behavior.
  const checkpoint = async (name,...args) => {
    if (!monthHistory || certificateHooks || directTarget || collectGames !== false) return null;
    try { const result=await monthHistory[name](...args); checkAbort(); return result; }
    catch(error) { checkAbort(); monthHistory=null; return null; }
  };
  await checkpoint('begin',list,selected);
  let expiresAt = Math.min(list.ts + ARCHIVE_LIST_CACHE_TTL_SECONDS * 1000, Date.now() + TTL_SECONDS * 1000);
  // One awaited group at a time: no cache lookahead survives a direct win.
  // Duplicate URLs retain original per-occurrence reads and callback identity.
  let bulkEnabled = Boolean(env) && new Set(selected).size === selected.length;
  let cachedGroup = new Map();
  const readMonthCache = async (key, index) => {
    if (!env) return null;
    if (cachedGroup.has(key)) return cachedGroup.get(key);
    if (bulkEnabled && index > 0) {
      const keys = selected.slice(index, index + 4).map(url =>
        `archive:games:v1:${username}:${archiveMonthFromUrl(url)}`);
      if (keys.length > 1) {
        try {
          const values = await env.GAMES_CACHE.get(keys, { type: "json", cacheTtl: 60 });
          checkAbort();
          if (!(values instanceof Map)) throw new Error("Invalid bulk cache response");
          cachedGroup = new Map(keys.map(item => [item, values.get(item) ?? null]));
          return cachedGroup.get(key);
        } catch {
          checkAbort();
          bulkEnabled = false;
          cachedGroup.clear();
        }
      }
    }
    return env.GAMES_CACHE.get(key, { type: "json", cacheTtl: 60 }).catch(() => null);
  };
  const rows = await runThrottled(selected.map((url, index) => async () => {
    checkAbort();
    const key = `archive:games:v1:${username}:${archiveMonthFromUrl(url)}`;
    const resumed = requireNegativeProof?null:await checkpoint('read',url);
    checkAbort();
    if (resumed && resumed.expiresAt > Date.now()) {
      negativeComplete=false;
      expiresAt=Math.min(expiresAt,resumed.expiresAt);
      onGames?.([],()=>resumed.edges);
      return [];
    }
    const cached = await readMonthCache(key, index);
    checkAbort();
    const cachedNegative=Boolean(requireNegativeProof&&cached?.negativeProvenance&&await validMonthlyNegativeProvenance(cached,username,url).catch(()=>false));
    if (cached?.schema === 1 && cached.url === url && Number.isFinite(cached.expiresAt) &&
        (!requireNegativeProof||cachedNegative) &&
        cached.expiresAt > Date.now() && Array.isArray(cached.games) && cached.games.every(validSanitizedArchiveGame)) {
      expiresAt = Math.min(expiresAt, cached.expiresAt);
      negativeComplete=negativeComplete&&cachedNegative;
      checkDirectArchiveWin(cached.games, username, directTarget);
      let monthEdges; const getMonthEdges = () => monthEdges ??= edgesFromGames(username, cached.games);
      if (certificateHooks) await optionalCertificateHook('month',{url,index,games:cached.games,getMonthEdges,expiresAt:cached.expiresAt,observedAt:Date.now(),source:'cache',negativeInputValid:await validMonthlyNegativeProvenance(cached,username,url).catch(()=>false)});
      onGames?.(cached.games, getMonthEdges);
      if(monthHistory?.active===true && !certificateHooks && !directTarget && collectGames===false && cached.games.every(validSanitizedArchiveGame))await checkpoint('month',{url,edges:getMonthEdges(),expiresAt:cached.expiresAt,observedAt:Date.now()});
      return collectGames === false ? [] : cached.games;
    }
    let providerTTL = 0, providerObservedAt;
    let data;
    try {
      const envelope=await shareArchiveFetch(env?.GAMES_CACHE,url,async sharedSignal=>{
        let ttl=0;
        const data=await fetchJSON(url,{signal:sharedSignal,metrics,cooldownKV:env?.GAMES_CACHE,
          onJSONResponse:response=>{ttl=archiveProviderTTL(response);}});
        const observedAt=Date.now(),now=new Date(observedAt),month=`${now.getUTCFullYear()}/${String(now.getUTCMonth()+1).padStart(2,'0')}`;
        return{data,providerTTL:ttl,observedAt,reuseUntil:observedAt+(archiveMonthFromUrl(url)<month?TTL_SECONDS:ttl)*1000};
      },{signal,reuseCompleted:!forceFresh});
      data=envelope.data;providerTTL=envelope.providerTTL;providerObservedAt=envelope.observedAt;
    }
    catch (error) {
      // Missing responses are never persisted as completed monthly coverage.
      if (isMissingMonthlyArchiveError(error)) {
        if (sinceMonth !== null && typeof onIncomplete === 'function') {
          incomplete = true;
          expiresAt = 0;
          onIncomplete();
          return [];
        }
        if (sinceMonth !== null) throw error;
        expiresAt = 0;
        return [];
      }
      throw error;
    }
    checkAbort();
    if (!Array.isArray(data.games)) throw new Error("Invalid monthly archive");
    // Negative-only raw provenance. Legacy sanitized cache rows cannot attest
    // that malformed raw rules were not discarded; they remain positive-only.
    const negativeInputValid=data.games.every(g=>g&&typeof g.rules==='string'&&['chess','chess960','bughouse','crazyhouse','kingofthehill','threecheck','oddschess'].includes(g.rules));
    const games = data.games.filter((game) => game.rules === "chess").map((game) => ({
      white: (game.white?.username || "").toLowerCase(),
      black: (game.black?.username || "").toLowerCase(),
      whiteResult: game.white?.result, blackResult: game.black?.result,
      url: game.url, timeClass: game.time_class,
      endTime: cleanProofTimestamp(game.end_time), opening: game.eco || game.eco_url || "",
    }));
    const now = new Date();
    const currentMonth = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
    // Historical files remain refreshable under existing 7-day maximum; never
    // claim immutable history. Current/future month requires provider freshness.
    const ttl = archiveMonthFromUrl(url) < currentMonth ? TTL_SECONDS : providerTTL;
    const observedExpiresAt = providerObservedAt + ttl * 1000;
    // Fresh complete raw responses form this job's observed snapshot even when
    // providerTTL0 forbids reuse. Aggregate caching and reusable certificates
    // still require expiresAt in the future; later jobs fetch that month again.
    negativeComplete=negativeComplete&&negativeInputValid&&validNegativeGames(username,games);
    expiresAt = Math.min(expiresAt, observedExpiresAt);
    if (env && ttl >= 60 && games.every(validSanitizedArchiveGame)) {
      const cachedMonth={schema:1,url,expiresAt:observedExpiresAt,games};
      // Complete raw-envelope validation; hashes detect corruption, not malicious KV writes.
      if(negativeInputValid && validNegativeGames(username,games)) {
        const provenance=await createMonthlyNegativeProvenance(cachedMonth,username,providerObservedAt).catch(()=>null);
        if(provenance)cachedMonth.negativeProvenance=provenance;
      }
      checkAbort();
      await env.GAMES_CACHE.put(key,JSON.stringify(cachedMonth),{expirationTtl:Math.floor(ttl)}).catch(()=>{});
    }
    checkAbort();
    checkDirectArchiveWin(games, username, directTarget);
    let monthEdges; const getMonthEdges = () => monthEdges ??= edgesFromGames(username, games);
    if (certificateHooks) await optionalCertificateHook('month',{url,index,games,getMonthEdges,expiresAt:observedExpiresAt,observedAt:providerObservedAt,source:'provider',negativeInputValid});
    onGames?.(games, getMonthEdges);
    if(monthHistory?.active===true && !certificateHooks && !directTarget && collectGames===false && games.every(validSanitizedArchiveGame))await checkpoint('month',{url,edges:getMonthEdges(),expiresAt:observedExpiresAt,observedAt:providerObservedAt});
    return collectGames === false ? [] : games;
  }), ARCHIVE_CONCURRENCY);
  checkAbort();
  if (certificateHooks && !incomplete) await optionalCertificateHook('finish');
  checkAbort();
  // Strict callers require every month; job-owned partial input has expiry0
  // and cannot publish an aggregate or a complete absence certificate.
  if(requireNegativeProof&&!negativeComplete) {incomplete=true;onIncomplete?.();expiresAt=0;}
  const coverage = { sinceMonth, expiresAt, observedAt:Date.now(),
    indexDigest:await archiveIndexDigest(list,sinceMonth,archiveLimit).catch(()=>null),...(negativeComplete?{negativeComplete:true}:{}) };
  // Existing expiry validation controls aggregate caching. A historical input
  // that expires while scanning cannot be promoted by checkpoint reuse.
  onCoverage?.(coverage);
  return attachArchiveCoverage((newestFirst ? rows.reverse() : rows).flat(), sinceMonth == null ? null : coverage);
}

// Existing manifest observedAt records this job's cache read, not a new provider observation.
// Provider observation and original expiry are preserved in validated provenance.
const MONTHLY_NEGATIVE_MAX_BYTES=2*1024*1024;
function monthlyNegativePayload(row,username,observedAt){
 return JSON.stringify({version:1,validator:'raw-rules-and-outcomes-v1',username,url:row.url,
   schema:row.schema,providerObservedAt:observedAt,expiresAt:row.expiresAt,games:row.games});
}
async function createMonthlyNegativeProvenance(row,username,providerObservedAt){
 if(row?.schema!==1||!validArchiveURL(row.url,username)||!Number.isFinite(providerObservedAt)||providerObservedAt>Date.now()||
    !Number.isFinite(row.expiresAt)||row.expiresAt<=Date.now()||row.expiresAt<=providerObservedAt||
    row.expiresAt-providerObservedAt>TTL_SECONDS*1000||!Array.isArray(row.games)||!validNegativeGames(username,row.games))return null;
 const payload=monthlyNegativePayload(row,username,providerObservedAt);
 const bytes=new TextEncoder().encode(payload).length;if(bytes>MONTHLY_NEGATIVE_MAX_BYTES)return null;
 return {version:1,validator:'raw-rules-and-outcomes-v1',username,url:row.url,schema:1,
   providerObservedAt,expiresAt:row.expiresAt,bytes,sha256:await certificateDigest(payload)};
}
async function validMonthlyNegativeProvenance(row,username,url){
 const p=row?.negativeProvenance;
 if(!p||p.version!==1||p.validator!=='raw-rules-and-outcomes-v1'||p.username!==username||p.url!==url||
    row.url!==url||p.schema!==1||p.expiresAt!==row.expiresAt)return false;
 const expected=await createMonthlyNegativeProvenance(row,username,p.providerObservedAt);
 return Boolean(expected&&expected.bytes===p.bytes&&expected.sha256===p.sha256&&row.expiresAt>Date.now());
}

function validArchiveURL(value, username) {
  return typeof value === "string" &&
    new RegExp(`^https://api\\.chess\\.com/pub/player/${username}/games/\\d{4}/(?:0[1-9]|1[0-2])$`).test(value);
}

function validSanitizedArchiveGame(game) {
  return game && typeof game === "object" && typeof game.white === "string" &&
    typeof game.black === "string" && typeof game.url === "string" &&
    typeof game.opening === "string" && (game.endTime === null || Number.isFinite(game.endTime)) &&
    [game.whiteResult, game.blackResult, game.timeClass].every((value) => value === undefined || typeof value === "string");
}



function profileShape(data, fallbackUsername) {
  const username = cleanUsername(data?.username || fallbackUsername);
  const countryUrl = typeof data?.country === "string" ? data.country : "";
  const country = countryUrl ? countryUrl.split("/").pop() : "";
  return {
    username,
    name: String(data?.name || ""),
    title: String(data?.title || ""),
    avatar: String(data?.avatar || ""),
    url: String(data?.url || `https://www.chess.com/member/${username}`),
    country,
    location: String(data?.location || ""),
    fide: Number.isFinite(data?.fide) ? data.fide : null,
    playerId: Number.isFinite(data?.player_id) ? data.player_id : null,
    isStreamer: Boolean(data?.is_streamer),
    twitchUrl: String(data?.twitch_url || ""),
    followers: Number.isFinite(data?.followers) ? data.followers : null,
    joined: Number.isFinite(data?.joined) ? data.joined : null,
    lastOnline: Number.isFinite(data?.last_online) ? data.last_online : null,
    status: String(data?.status || ""),
  };
}

async function fetchBasicProfileJSON(env, username, { signal = null, metrics = null } = {}) {
  const url = `${CHESS_API}${username}`;
  const envelope = await shareArchiveFetch(env?.GAMES_CACHE, url, async sharedSignal => ({
    data: await fetchJSON(url, { signal: sharedSignal, metrics, cooldownKV: env?.GAMES_CACHE }),
  }), { signal, reuseCompleted: false });
  return envelope.data;
}

async function fetchProfileDetails(username, env = null, previous = null, metrics = null) {
  const data = await fetchBasicProfileJSON(env, username, { metrics });
  const profile = profileShape(data, username);
  profile.enrichment = {stats:"fresh",recentGames:env?"fresh":"unavailable",retryAfterSeconds:PARTIAL_PROFILE_TTL_SECONDS};
  const failed = async (section,error) => {
    const retained = section === "stats"
      ? previous?.stats && Object.keys(previous.stats).length > 0 && previous.enrichment?.stats !== "unavailable"
      : Array.isArray(previous?.recentGames) && (previous.recentGames.length > 0 || ["fresh","stale"].includes(previous.enrichment?.recentGames));
    profile[section] = retained ? previous[section] : section === "stats" ? {} : [];
    profile.enrichment[section] = retained ? "stale" : "unavailable";
    if (env && isRateLimitError(error))
      profile.enrichment.retryAfterSeconds = Math.max(PARTIAL_PROFILE_TTL_SECONDS, await rememberRateLimit(env.GAMES_CACHE,error.retryAfter,error.retryUntil));
  };
  try {
    const stats = await fetchJSON(`${CHESS_API}${username}/stats`, { metrics, cooldownKV: env?.GAMES_CACHE });
    profile.stats = statsShape(stats);
  } catch (error) {
    await failed("stats",error);
  }
  if (env) {
    try {
      profile.recentGames = await fetchRecentProfileGames(env, username, () => {profile.enrichment.recentGames = "stale";}, metrics);
    } catch (error) {
      await failed("recentGames",error);
    }
  }
  return profile;
}

async function fetchRecentProfileGames(env, username, onStale = null, metrics = null) {
  const games = await readOrFetchGames(env, { username, archiveLimit: 2, metrics }, null, onStale);
  return games
    .filter((game) => game.white === username || game.black === username)
    .sort((a, b) => (b.endTime || 0) - (a.endTime || 0))
    .slice(0, 5)
    .map((game) => recentGameShape(game, username))
    .filter(Boolean);
}

function recentGameShape(game, username) {
  const isWhite = game.white === username;
  const opponent = isWhite ? game.black : game.white;
  if (!opponent) return null;
  const mine = isWhite ? game.whiteResult : game.blackResult;
  const theirs = isWhite ? game.blackResult : game.whiteResult;
  const result = mine === "win"
    ? "win"
    : theirs === "win"
      ? "loss"
      : "draw";
  return {
    opponent,
    result,
    color: isWhite ? "white" : "black",
    timeClass: String(game.timeClass || ""),
    url: String(game.url || ""),
    endTime: cleanProofTimestamp(game.endTime),
  };
}

function statsShape(stats) {
  return {
    rapid: gameStatShape(stats?.chess_rapid),
    blitz: gameStatShape(stats?.chess_blitz),
    bullet: gameStatShape(stats?.chess_bullet),
  };
}

function gameStatShape(stat) {
  if (!stat || typeof stat !== "object") return null;
  const record = stat.record || {};
  const games = ["win", "loss", "draw"].reduce((sum, key) =>
    sum + (Number.isFinite(record[key]) ? record[key] : 0), 0);
  return {
    rating: Number.isFinite(stat.last?.rating) ? stat.last.rating : null,
    best: Number.isFinite(stat.best?.rating) ? stat.best.rating : null,
    games: games || null,
    wins: Number.isFinite(record.win) ? record.win : null,
    losses: Number.isFinite(record.loss) ? record.loss : null,
    draws: Number.isFinite(record.draw) ? record.draw : null,
  };
}

function suggestionShape(data, source = "cloudflare") {
  const username = cleanUsername(data?.username);
  if (!username) return null;
  return {
    username,
    name: String(data?.name || data?.display || ""),
    title: String(data?.title || ""),
    avatar: String(data?.avatar || ""),
    url: String(data?.url || `https://www.chess.com/member/${username}`),
    country: String(data?.country || ""),
    followers: Number.isFinite(data?.followers) ? data.followers : null,
    status: String(data?.status || ""),
    source: "",
    score: Number.isFinite(data?.score) ? data.score : null,
    rank: Number.isFinite(data?.rank) ? data.rank : null,
  };
}

async function readOrFetchProfile(env, username, options = {}) {
  const cached = await readCachedProfile(env, username);
  if (cached) return cached;
  try {
    const data = await fetchBasicProfileJSON(env, username, { signal: options.signal });
    const profile = profileShape(data, username);
    await env.GAMES_CACHE.put(`profile:${username}`, JSON.stringify({ ts: Date.now(), profile }), {
      expirationTtl: KV_RETENTION_SECONDS,
      metadata: { username, type: "profile" },
    });
    return profile;
  } catch (error) {
    if (options.signal?.aborted) throw abortSignalError(options.signal);
    if (options.strict && !isMissingProfileError(error)) throw error;
    return null;
  }
}

async function readCachedProfile(env, username) {
  const cached = await env.GAMES_CACHE.get(`profile:${username}`, { type: "json", cacheTtl: 60 });
  return cached?.profile && typeof cached.profile === "object" ? cached.profile : null;
}

async function addProfilesFromKV(env, query, seen, maxCandidates) {
  let cursor;
  let pages = 0;
  do {
    const listed = await env.GAMES_CACHE.list({ prefix: "profile:", limit: 1000, cursor });
    for (const key of listed.keys || []) {
      const username = cleanUsername(key.name.replace(/^profile:/, ""));
      if (!username || !username.includes(query)) continue;
      const profile = await readCachedProfile(env, username);
      if (isBlockedUsername(username)) continue;
      seen.set(username, suggestionShape(profile || { username }, "cloudflare cache"));
      if (seen.size >= maxCandidates) return;
    }
    cursor = listed.cursor;
    pages++;
  } while (cursor && pages < 3 && seen.size < maxCandidates);
}

async function addLeaderboardSuggestions(query, seen, maxCandidates, env = null) {
  if (seen.size >= maxCandidates) return;
  try {
    const data = await fetchJSON("https://api.chess.com/pub/leaderboards", { cooldownKV: env?.GAMES_CACHE });
    const groups = [
      ["live_rapid", "Rapid leaderboard"],
      ["live_blitz", "Blitz leaderboard"],
      ["live_bullet", "Bullet leaderboard"],
    ];
    for (const [key, source] of groups) {
      const rows = Array.isArray(data?.[key]) ? data[key] : [];
      for (const row of rows.slice(0, 25)) {
        if (isBlockedUsername(row.username)) continue;
        const item = suggestionShape({
          username: row.username,
          name: row.name,
          title: row.title,
          avatar: row.avatar,
          url: row.url,
          score: row.score,
          rank: row.rank,
        }, source);
        if (!item || isBlockedUsername(item.username) || !matchesSuggestion(item, query)) continue;
        seen.set(item.username, item);
        if (seen.size >= maxCandidates) return;
      }
    }
  } catch {
    // Suggestions are best-effort; cached/profile matches still work.
  }
}

async function addTitledSuggestions(env, query, seen, maxCandidates) {
  if (seen.size >= maxCandidates) return;
  for (const title of TITLED_GROUPS) {
    const players = await readTitledPlayers(env, title);
    for (const username of players) {
      const key = cleanUsername(username);
      if (!key || isBlockedUsername(key) || !key.includes(query) || seen.has(key)) continue;
      const item = suggestionShape({ username: key, title }, "");
      if (item) seen.set(item.username, item);
      if (seen.size >= maxCandidates) return;
    }
  }
}

async function readTitledPlayers(env, title) {
  const key = `titled:${title.toLowerCase()}`;
  try {
    const cached = await env.GAMES_CACHE.get(key, { type: "json", cacheTtl: 300 });
    if (Array.isArray(cached?.players)) return cached.players;
  } catch {
    // Continue to live fetch.
  }
  try {
    const data = await fetchJSON(`https://api.chess.com/pub/titled/${title}`, { cooldownKV: env.GAMES_CACHE });
    const players = Array.isArray(data?.players) ? data.players.map(cleanUsername).filter(Boolean) : [];
    await env.GAMES_CACHE.put(key, JSON.stringify({ ts: Date.now(), players }), {
      expirationTtl: KV_RETENTION_SECONDS,
      metadata: { title, type: "titled" },
    });
    return players;
  } catch {
    return [];
  }
}

function matchesSuggestion(item, query) {
  return item.username.includes(query) || String(item.name || "").toLowerCase().includes(query);
}

function suggestionScore(item, query) {
  let score = 0;
  if (item.username === query) score += 1000;
  if (item.username.startsWith(query)) score += 500;
  if (String(item.name || "").toLowerCase().startsWith(query)) score += 250;
  if (item.avatar) score += 60;
  if (item.title) score += 30;
  if (Number.isFinite(item.rank)) score += Math.max(0, 30 - item.rank);
  if (Number.isFinite(item.followers)) score += Math.min(40, Math.log10(item.followers + 1) * 8);
  return score;
}

async function fetchJSON(url, { signal = null, metrics = null, onJSONResponse = null, cooldownKV = null } = {}) {
  for (let attempt = 0; attempt <= FETCH_RETRIES; attempt++) {
    if (signal?.aborted) throw abortSignalError(signal);
    // This is inside a genuinely new shared fill, so cache hits and existing
    // subscribers stay usable. Recheck for every physical retry as well.
    const activeLimit = cooldownKV ? await readRateLimit(cooldownKV) : null;
    if (signal?.aborted) throw abortSignalError(signal);
    if (activeLimit) throw Object.assign(new UpstreamHTTPError(429, url, activeLimit.retryAfter), { retryUntil: activeLimit.until });
    const controller = new AbortController();
    const abortFromParent = () => controller.abort(abortSignalError(signal));
    if (signal) signal.addEventListener("abort", abortFromParent, { once: true });
    const timeout = setTimeout(
      () => controller.abort(abortError(`Timed out fetching ${url}`)),
      FETCH_TIMEOUT_MS,
    );
    try {
      metrics?.count("upstream_attempts");
      const fetchStarted = metrics?.now();
      let response;
      try { response = await fetch(url, {
        headers: {
          "Accept": "application/json",
          "User-Agent": "chess-connections-cache/2.0 (+https://github.com/tetizz/Connections/issues)",
        },
        signal: controller.signal,
      }); } catch (error) { metrics?.count("upstream_transport_errors"); throw error; }
      finally { if (metrics) metrics.duration("upstream_wall_ms", metrics.now()-fetchStarted); }
      if (response.status === 429) metrics?.count("upstream_429");
      if (response.status >= 500) metrics?.count("upstream_5xx");
      if (response.ok) {
        const parseStarted = metrics?.now();
        try { const data = await response.json(); onJSONResponse?.(response); return data; }
        finally { if (metrics) metrics.duration("json_parse_wall_ms", metrics.now()-parseStarted); }
      }

      const retryAfter = parseRetryAfter(response.headers);
      const canRetry =
        attempt < FETCH_RETRIES &&
        (response.status >= 500 || (response.status === 429 && retryAfter <= 2));

      if (!canRetry) {
        const failure = new UpstreamHTTPError(response.status, url, retryAfter);
        if (response.status === 429) {
          failure.retryUntil = Math.min(Number.MAX_SAFE_INTEGER, Date.now() + clampRetryAfter(retryAfter) * 1000);
          if (cooldownKV) await rememberRateLimit(cooldownKV, retryAfter, failure.retryUntil);
        }
        throw failure;
      }

      if (retryAfter) await delayWithSignal(retryAfter * 1000, signal);
    } catch (error) {
      if (signal?.aborted) throw abortSignalError(signal);
      if (attempt < FETCH_RETRIES && error?.name === "AbortError") continue;
      throw error;
    } finally {
      clearTimeout(timeout);
      if (signal) signal.removeEventListener("abort", abortFromParent);
    }
  }

  throw new Error(`Failed to fetch ${url}`);
}

async function runThrottled(tasks, concurrency) {
  const results = new Array(tasks.length);
  let next = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (next < tasks.length) {
      const index = next++;
      results[index] = await tasks[index]();
    }
  });
  await Promise.all(workers);
  return results;
}

function cleanUsername(value) {
  let input = String(value || "").trim();
  if (!input) return "";
  try {
    input = decodeURIComponent(input);
  } catch {
    return "";
  }
  const profileMatch = input.match(
    /^(?:https?:\/\/)?(?:www\.)?chess\.com\/member\/([^/?#]+)\/?(?:[?#].*)?$/i,
  ) || input.match(
    /^(?:https?:\/\/)?api\.chess\.com\/pub\/player\/([^/?#]+)\/?(?:[?#].*)?$/i,
  );
  if (profileMatch) input = profileMatch[1];
  if (input.startsWith("@")) input = input.slice(1);
  const normalized = input.toLowerCase();
  return /^[a-z0-9_-]{1,50}$/.test(normalized) ? normalized : "";
}

function cleanPartialUsername(value) {
  return String(value || "").toLowerCase().trim().replace(/[^a-z0-9_-]/g, "").slice(0, 50);
}

function normalizePath(start, target, path) {
  const clean = path.filter(Boolean);
  if (!clean.length) return [start, target];
  if (clean[0] !== start) clean.unshift(start);
  if (clean[clean.length - 1] !== target) clean.push(target);
  return clean.slice(0, MAX_CHAIN_NODES);
}

function chainKey(path) {
  return path.map(cleanUsername).filter(Boolean).join(">");
}

function chainStepCount(chain) {
  return Array.isArray(chain?.path) && chain.path.length >= 2
    ? chain.path.length - 1
    : Number.POSITIVE_INFINITY;
}

function connectionCount(path, fallback) {
  if (Array.isArray(path) && path.length >= 2) return Math.max(0, path.length - 2);
  if (Number.isFinite(fallback)) return Math.max(0, Math.min(MAX_CHAIN_NODES - 2, fallback));
  return 0;
}

function normalizeEntries(entries) {
  if (!Array.isArray(entries)) return [];
  const normalized = entries
    .map((entry) => {
      const start = cleanUsername(entry.start);
      const target = cleanUsername(entry.target);
      const range = cleanRange(entry.range) || "auto";
      const path = normalizePath(start, target, Array.isArray(entry.path)
        ? entry.path.slice(0, MAX_CHAIN_NODES).map(cleanUsername).filter(Boolean)
        : []);
      const steps = Math.max(0, path.length - 1);
      const length = connectionCount(path, parseInt(entry.length, 10));
      const submittedHops = cleanHopList(entry.hops);
      const hops = submittedHops.length === path.length - 1 ? submittedHops : [];
      if (!start || !target || start === target || path.length < 2 ||
          isBlockedUsername(start) || isBlockedUsername(target) || pathHasBlockedUser(path)) return null;
      return {
        start,
        target,
        range,
        length,
        connections: length,
        steps,
        path,
        hops,
        pathKey: chainKey(path),
        ts: Number.isFinite(entry.ts) ? entry.ts : Date.now(),
      };
    })
    .filter(Boolean);
  const unique = new Map();
  for (const entry of normalized) {
    const uniqueKey = `${entry.range}|${entry.pathKey}`;
    const current = unique.get(uniqueKey);
    if (!current || isBetterStoredEntry(entry, current)) {
      unique.set(uniqueKey, entry);
    }
  }
  const uniquePairs = new Map();
  for (const entry of unique.values()) {
    const pairKey = `${entry.start}|${entry.target}|${entry.range}`;
    const current = uniquePairs.get(pairKey);
    if (!current || isBetterPairRoute(entry, current)) {
      uniquePairs.set(pairKey, entry);
    }
  }
  return [...uniquePairs.values()];
}

function isBetterStoredEntry(candidate, current) {
  if (candidate.length !== current.length) return candidate.length > current.length;
  if (candidate.steps !== current.steps) return candidate.steps > current.steps;
  return candidate.ts < current.ts;
}

async function readSubmitWindow(kv, key) {
  const now = Date.now();
  const raw = await kv.get(key);
  if (!raw) return { startedAt: now, count: 0 };
  try {
    const parsed = JSON.parse(raw);
    if (Number.isFinite(parsed.startedAt) &&
        Number.isFinite(parsed.count) &&
        now - parsed.startedAt < SUBMIT_WINDOW_SECONDS * 1000) {
      return parsed;
    }
  } catch {
    // Old deployments stored a timestamp string. Treat that as expired so
    // legitimate quick-target submissions are not blocked after deploy.
  }
  return { startedAt: now, count: 0 };
}

function connectorLeaderboard(chains) {
  const players = new Map();
  for (const chain of chains) {
    const middlePlayers = [...new Set(chain.path.slice(1, -1))];
    for (const username of middlePlayers) {
      const current = players.get(username) || {
        username,
        count: 0,
        latestTs: 0,
        examples: [],
      };
      current.count++;
      current.latestTs = Math.max(current.latestTs, chain.ts);
      if (current.examples.length < 3) {
        current.examples.push({
          start: chain.start,
          target: chain.target,
          steps: chain.steps,
        });
      }
      players.set(username, current);
    }
  }

  return [...players.values()].sort((a, b) =>
    b.count - a.count ||
    b.latestTs - a.latestTs ||
    a.username.localeCompare(b.username));
}

function leaderboardForCategory(category, chains, events) {
  if (category === "fastest") return fastestLeaderboard(events);
  if (category === "top_targets") return topTargetsLeaderboard(events);
  if (category === "searched") return searchedLeaderboard(events);
  if (category === "recent") return recentDiscoveriesLeaderboard(chains, events);
  return connectorLeaderboard(chains).map((entry) => ({ ...entry, category: "connectors" }));
}

function fastestLeaderboard(events) {
  const rows = events
    .filter((event) => ["found", "saved"].includes(event.outcome) && Number.isFinite(event.durationMs) && event.durationMs > 0)
    .map((event) => eventLeaderboardRow(event, "fastest"))
    .filter(Boolean);
  return dedupeLeaderboardRowsByPair(rows)
    .sort((a, b) => a.durationMs - b.durationMs || (a.steps || 99) - (b.steps || 99) || b.latestTs - a.latestTs);
}

function topTargetsLeaderboard(events) {
  const targets = new Map();
  for (const event of events.filter((item) => ["found", "saved"].includes(item.outcome))) {
    if (isBlockedUsername(event.start) || isBlockedUsername(event.target) || pathHasBlockedUser(event.path)) continue;
    const current = targets.get(event.target) || {
      category: "top_targets",
      username: event.target,
      target: event.target,
      count: 0,
      uniqueStarts: new Set(),
      latestTs: 0,
      examples: [],
    };
    current.count++;
    current.uniqueStarts.add(event.start);
    current.latestTs = Math.max(current.latestTs, event.ts);
    if (current.examples.length < 3) current.examples.push({ start: event.start, target: event.target, steps: event.steps });
    targets.set(event.target, current);
  }
  return [...targets.values()]
    .map((entry) => ({ ...entry, uniqueStarts: entry.uniqueStarts.size }))
    .sort((a, b) => b.uniqueStarts - a.uniqueStarts || b.count - a.count || b.latestTs - a.latestTs);
}

function searchedLeaderboard(events) {
  const players = new Map();
  for (const event of events) {
    if (isBlockedUsername(event.start) || isBlockedUsername(event.target) || pathHasBlockedUser(event.path)) continue;
    for (const username of [event.start, event.target]) {
      if (!username || isBlockedUsername(username)) continue;
      const current = players.get(username) || {
        category: "searched",
        username,
        count: 0,
        latestTs: 0,
        examples: [],
      };
      current.count++;
      current.latestTs = Math.max(current.latestTs, event.ts);
      if (current.examples.length < 3) current.examples.push({ start: event.start, target: event.target, steps: event.steps });
      players.set(username, current);
    }
  }
  return [...players.values()].sort((a, b) => b.count - a.count || b.latestTs - a.latestTs);
}

function recentDiscoveriesLeaderboard(chains, events) {
  const eventRows = events
    .filter((event) => ["found", "saved"].includes(event.outcome) && Array.isArray(event.path) && event.path.length >= 2)
    .map((event) => eventLeaderboardRow(event, "recent"))
    .filter(Boolean);
  const chainRows = chains.map((chain) => ({
    category: "recent",
    username: chain.start,
    target: chain.target,
    count: chain.length,
    steps: chain.steps,
    length: chain.length,
    path: chain.path,
    latestTs: chain.ts,
    examples: [{ start: chain.start, target: chain.target, steps: chain.steps }],
  }));
  return dedupeLeaderboardRowsByPair([...eventRows, ...chainRows]).sort((a, b) => b.latestTs - a.latestTs);
}

function eventLeaderboardRow(event, category) {
  const start = cleanUsername(event.start);
  const target = cleanUsername(event.target);
  const path = normalizePath(start, target, Array.isArray(event.path)
    ? event.path.slice(0, MAX_CHAIN_NODES).map(cleanUsername).filter(Boolean)
    : []);
  if (!start || !target || start === target || path.length < 2 ||
      isBlockedUsername(start) || isBlockedUsername(target) || pathHasBlockedUser(path)) return null;
  const steps = Math.max(0, path.length - 1);
  const length = connectionCount(path, parseInt(event.length, 10));
  return {
    category,
    username: start,
    target,
    count: category === "fastest" ? event.durationMs : length,
    durationMs: event.durationMs,
    steps,
    length,
    path,
    latestTs: Number.isFinite(event.ts) ? event.ts : Date.now(),
    quality: event.quality,
    examples: [{ start, target, steps }],
  };
}

function dedupeLeaderboardRowsByPair(rows) {
  const pairs = new Map();
  for (const row of rows) {
    const key = `${row.username}|${row.target}`;
    const current = pairs.get(key);
    if (!current || isBetterLeaderboardRow(row, current)) pairs.set(key, row);
  }
  return [...pairs.values()];
}

function isBetterLeaderboardRow(candidate, current) {
  if (candidate.steps !== current.steps) return candidate.steps < current.steps;
  const candidateProofs = cleanHopList(candidate.hops).length;
  const currentProofs = cleanHopList(current.hops).length;
  if (candidateProofs !== currentProofs) return candidateProofs > currentProofs;
  if (Number.isFinite(candidate.durationMs) && Number.isFinite(current.durationMs) &&
      candidate.durationMs !== current.durationMs) {
    return candidate.durationMs < current.durationMs;
  }
  return candidate.latestTs > current.latestTs;
}

async function putGamesCache(kv, kvKey, parsed, games) {
  try {
    const coverage = games.archiveCoverage;
    if (parsed.sinceMonth != null && !sharedCoverageFresh({ coverage }, parsed)) return;
    const ts = Date.now();
    if (parsed.sinceMonth == null) attachGameObservation(games, ts);
    await kv.put(kvKey, JSON.stringify({
      schema: CACHE_SCHEMA_VERSION,
      ts,
      games,
      ...(parsed.sinceMonth != null ? { coverage } : {}),
    }), {
      expirationTtl: KV_RETENTION_SECONDS,
      metadata: {
        username: parsed.username,
        range: Number.isFinite(parsed.archiveLimit) ? `recent:${parsed.archiveLimit}` : "all",
        ts,
      },
    });
    await putEdgesCache(kv, cacheKeyFromParsed(parsed), parsed, edgesFromGames(parsed.username, games), ts);
  } catch (error) {
    console.warn(JSON.stringify({
      event: "games_cache_write_failed",
      key: kvKey,
      message: error?.message || String(error),
    }));
  }
}

async function putEdgesCache(kv, key, parsed, edges, ts = Date.now()) {
  try {
    const coverage = edges.archiveCoverage;
    if (parsed.sinceMonth != null && !sharedCoverageFresh({ coverage }, parsed)) return;
    await kv.put(edgeCacheKey(key), JSON.stringify({
      schema: CACHE_SCHEMA_VERSION,
      ts,
      edges: serializeEdges(edges),
      ...(parsed.sinceMonth != null ? { coverage } : {}),
    }), {
      expirationTtl: KV_RETENTION_SECONDS,
      metadata: {
        username: parsed.username,
        range: Number.isFinite(parsed.archiveLimit) ? `recent:${parsed.archiveLimit}` : "all",
        type: "edges",
        ts,
      },
    });
  } catch (error) {
    console.warn(JSON.stringify({
      event: "edges_cache_write_failed",
      key,
      message: error?.message || String(error),
    }));
  }
}

function staleGames(key, games, retryAfter, reason = "rate-limited") {
  return json({
    source: "cloudflare-kv-stale",
    key,
    games,
    stale: true,
    reason,
    retryAfter,
  }, 200, "public, max-age=30, stale-while-revalidate=300");
}

function rateLimited(key, retryAfter) {
  return json({
    error: "Chess.com rate limited this request. Try again shortly.",
    key,
    retryAfter,
  }, 429, "no-store", {
    "Retry-After": String(retryAfter),
  });
}

async function readRateLimit(kv) {
  try {
    const record = await kv.get(CHESS_RATE_LIMIT_KEY, { type: "json" });
    if (!record || !Number.isFinite(record.until)) return null;
    const retryAfter = Math.ceil((record.until - Date.now()) / 1000);
    return retryAfter > 0 ? { retryAfter, until: record.until } : null;
  } catch {
    return null;
  }
}

async function rememberRateLimit(kv, retryAfter, retryUntil = null) {
  const seconds = clampRetryAfter(retryAfter);
  const now = Date.now();
  const existing = await readRateLimit(kv);
  // Best effort against the observed KV record, not an atomic global maximum.
  const observedUntil = Number.isFinite(retryUntil)
    ? retryUntil : Math.min(Number.MAX_SAFE_INTEGER, now + seconds * 1000);
  if (existing?.until >= observedUntil) {
    return Math.max(0, Math.ceil((existing.until - Date.now()) / 1000));
  }
  const until = Math.max(observedUntil, existing?.until || 0);
  const record = { until };
  try {
    // One bounded key expires logically at until. Omitting a physical TTL avoids
    // deleting a valid long provider deadline earlier than its not-before time.
    await kv.put(CHESS_RATE_LIMIT_KEY, JSON.stringify(record));
  } catch (error) {
    console.warn(JSON.stringify({
      event: "rate_limit_cache_write_failed",
      message: error?.message || String(error),
    }));
  }
  return Math.max(0, Math.ceil((until - now) / 1000));
}

function parseRetryAfter(headers) {
  const value = headers.get("Retry-After");
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.ceil(seconds));
  const date = Date.parse(value);
  if (!Number.isFinite(date)) return 0;
  return Math.max(0, Math.ceil((date - Date.now()) / 1000));
}

function clampRetryAfter(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return RATE_LIMIT_COOLDOWN_SECONDS;
  return Math.max(15, Math.ceil(seconds));
}

function isRateLimitError(error) {
  return error instanceof UpstreamHTTPError && error.status === 429;
}

function isMissingArchivesError(error) {
  return error instanceof UpstreamHTTPError &&
    (error.status === 404 || error.status === 410) &&
    /\/games\/archives$/i.test(error.url || "");
}

function isMissingMonthlyArchiveError(error) {
  return error instanceof UpstreamHTTPError &&
    (error.status === 404 || error.status === 410) &&
    /\/games\/\d{4}\/\d{2}\/?$/i.test(error.url || "");
}

function isMissingProfileError(error) {
  return error instanceof UpstreamHTTPError &&
    (error.status === 404 || error.status === 410) &&
    /\/pub\/player\/[^/]+\/?$/i.test(error.url || "");
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function delayWithSignal(ms, signal = null) {
  if (!signal) return delay(ms);
  if (signal.aborted) return Promise.reject(abortSignalError(signal));
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", onAbort);
      reject(abortSignalError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function abortError(message = "operation aborted") {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function abortSignalError(signal) {
  return signal?.reason instanceof Error ? signal.reason : abortError();
}

async function withAbortTimeout(operation, ms) {
  const controller = new AbortController();
  const timeoutId = setTimeout(
    () => controller.abort(abortError("operation timed out")),
    Math.max(1, Number(ms) || 1),
  );
  try {
    return await operation(controller.signal);
  } finally {
    clearTimeout(timeoutId);
  }
}

async function withTimeout(promise, ms) {
  let timeoutId;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error("operation timed out")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timeoutId);
  }
}

class UpstreamHTTPError extends Error {
  constructor(status, url, retryAfter = 0) {
    super(`HTTP ${status} on ${url}`);
    this.name = "UpstreamHTTPError";
    this.status = status;
    this.url = url;
    this.retryAfter = retryAfter;
  }
}

export const __test = Object.freeze({
  createSearchEdgeReader,
  DirectWinFound,
  checkDirectArchiveWin,
  readArchiveList,
  sharedSinceMonth,
  selectSharedArchives,
  sharedWindowCacheKey,
  sharedCoverageFresh,
  readOrFetchGames,
  readCachedGames,
  readCachedEdges,
  readOrFetchEdges,
  putGamesCache,
  edgesFromGames,
  archiveProviderTTL,
  SEARCH_POLICY_VERSION,
  SEARCH_MAX_LIFETIME_MS,
  SEARCH_MAX_NO_PROGRESS_ATTEMPTS,
  searchJobKey,
  searchPublicJobKey,
  searchDurableName,
  readSearchJob,
  readPublicSearchJob,
  publicSearchJob,
  writePublicSearchJob,
  publicSearchJobShape,
  advanceServerSearch,
  cleanUsername,
  enrichHopsFromCache,
  fetchGames,
  graphIndexPathFromReverseTree,
  graphIndexReverseTree,
  initialSearchState,
  legacyPairWarmRoutes,
  putEdgesCache,
  readOrFetchProfile,
  rebuildGraphIndex,
  recoverStaleSearchLease,
  runSearchJob,
  searchPauseUntil,
  searchJobShape,
  selectGraphCachePlans,
  shouldKeepCheckingFastLane,
  tryFastLaneConnection,
  tryVerifiedGraphRouteHint,
  verifyLiveGameProof,
  verifyPathHops,
  withAbortTimeout,
  warmVerificationRoutes,
});

function json(body, status = 200, cacheControl = null, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS,
      ...extraHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheControl || (status === 200 ? "public, max-age=60" : "no-store"),
    },
  });
}
