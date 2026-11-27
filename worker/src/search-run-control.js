export const SEARCH_MAX_LIFETIME_MS = 30 * 60 * 1000;
export const SEARCH_MAX_NO_PROGRESS_ATTEMPTS = 12;

const active = job => job && ["queued", "running"].includes(job.status);
const count = value => Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;

export function meaningfulSearchProgress(job) {
  return [count(job.stats?.expanded), count(job.stats?.fetched),
    Boolean(job.search?.profileChecked), Boolean(job.search?.fastLaneChecked)].join("|");
}

// A retry may update its lease and status, but cannot buy itself more lifetime.
export function boundSearchRun(job, previous = null, claim = false, now = Date.now()) {
  if (!job) return job;
  const prior = previous?.runControl;
  const incoming = job.runControl || {};
  const createdAt = previous?.createdAt ?? job.createdAt;
  const naturalDeadline = Number.isFinite(createdAt) && createdAt > 0
    ? createdAt + SEARCH_MAX_LIFETIME_MS : now;
  const recordedDeadline = prior?.deadlineAt ?? incoming.deadlineAt;
  const control = {
    deadlineAt: Math.min(naturalDeadline, Number.isFinite(recordedDeadline) ? recordedDeadline : naturalDeadline),
    attempts: count(prior?.attempts ?? incoming.attempts),
    noProgressAttempts: count(prior?.noProgressAttempts ?? incoming.noProgressAttempts),
    progressMarker: String(prior?.progressMarker ?? incoming.progressMarker ?? ""),
    stopReason: String(prior?.stopReason ?? incoming.stopReason ?? ""),
  };
  if (prior?.stopReason) return { ...previous, runControl: control };
  let next = { ...job, createdAt, runControl: control };
  if (!active(next)) return next;
  if (claim) {
    const marker = meaningfulSearchProgress(next);
    control.noProgressAttempts = control.progressMarker && marker === control.progressMarker
      ? control.noProgressAttempts + 1 : 0;
    control.progressMarker = marker;
    control.attempts++;
  }
  const reason = now >= control.deadlineAt ? "deadline"
    : control.noProgressAttempts >= SEARCH_MAX_NO_PROGRESS_ATTEMPTS ? "no-progress" : "";
  if (!reason) return next;
  control.stopReason = reason;
  return {
    ...next,
    status: "timeout",
    outcome: "timeout",
    progress: reason === "deadline"
      ? "Search reached its time limit. Any connection already found remains saved. Start a new search to try again."
      : "Search stopped after repeated attempts made no progress. Any connection already found remains saved. Start a new search to try again.",
    processingUntil: 0,
    processingToken: "",
    updatedAt: now,
    durationMs: Math.max(0, now - Number(next.startedAt || createdAt || now)),
  };
}
