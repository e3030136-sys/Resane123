/**
 * Append-only request store.
 *
 * Design decisions
 * - Three NDJSON files: submissions, status events, audit trail. Every write is
 *   serialised through an in-process queue, appended with `O_APPEND` and
 *   `datasync`-ed before the API answers 201 — the response never claims success
 *   before the record is durably on disk.
 * - Status changes are events, never in-place edits, so history is recoverable
 *   and a corrupted line cannot destroy earlier data.
 * - Reading tolerates damaged lines (they are counted and skipped) instead of
 *   failing the whole listing.
 * - One writer process per DATA_DIR is assumed; the queue makes concurrent
 *   requests inside that process safe. See docs/QA-REPORT.md.
 */
import { mkdir, open, readFile } from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { DATA_DIR } from "./config.mjs";
import { digits } from "./http.mjs";

export const STATUSES = {
  new: "جدید",
  reviewing: "در حال بررسی",
  follow_up: "نیازمند پیگیری",
  approved: "تأیید شده",
  rejected: "رد شده",
  completed: "تکمیل شده",
};

export const STATUS_KEYS = Object.keys(STATUSES);

/**
 * Transition policy (server-side authority; the console only renders it).
 *
 *   new        → reviewing | follow_up | approved | rejected
 *   reviewing  → follow_up | approved | rejected
 *   follow_up  → reviewing | approved | rejected
 *   approved   → completed | rejected
 *   rejected   → (terminal)
 *   completed  → (terminal)
 *
 * Backward moves (e.g. approved → reviewing) are deliberately not allowed: once a
 * decision is recorded it stays in the history. A terminal request can only be
 * reopened through the explicit, audited `reopen` action (see REOPEN_TARGET).
 */
export const TRANSITIONS = {
  new: ["reviewing", "follow_up", "approved", "rejected"],
  reviewing: ["follow_up", "approved", "rejected"],
  follow_up: ["reviewing", "approved", "rejected"],
  approved: ["completed", "rejected"],
  rejected: [],
  completed: [],
};

export const TERMINAL_STATUSES = new Set(["rejected", "completed"]);
/** Reopening is only allowed back into «در حال بررسی» and always needs a note. */
export const REOPEN_TARGET = "reviewing";

/** A note is mandatory for these transitions so the trail explains itself. */
export const NOTE_REQUIRED = new Set(["rejected", "follow_up"]);

export const allowedTransitions = (from) => TRANSITIONS[from] ?? [];
export const isTerminal = (status) => TERMINAL_STATUSES.has(status);

/** Error with an HTTP status and a stable code the API layer translates. */
const storeError = (status, code) => Object.assign(new Error(code), { status, code });

/* ------------------------------------------------- per-request serialisation */

const locks = new Map();

/**
 * Serialises work per key inside this process. Status validation and the event
 * append both run inside the same critical section, so two concurrent changes to
 * one request cannot both read the same "previous" status.
 */
export function withLock(key, task) {
  const previous = locks.get(key) ?? Promise.resolve();
  const result = previous.then(task, task);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  locks.set(key, tail);
  tail.finally(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  return result;
}

export const FILES = {
  requests: path.join(DATA_DIR, "requests.ndjson"),
  events: path.join(DATA_DIR, "status-events.ndjson"),
  audit: path.join(DATA_DIR, "audit.ndjson"),
};

/* ------------------------------------------------------------- write queue */

const queues = new Map();

function enqueue(file, task) {
  const previous = queues.get(file) ?? Promise.resolve();
  const next = previous.then(task, task);
  // Keep the chain alive even when a write fails; the caller still sees the error.
  queues.set(
    file,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

export async function appendRecord(file, record) {
  return enqueue(file, async () => {
    await mkdir(DATA_DIR, { recursive: true, mode: 0o750 });
    const handle = await open(file, "a", 0o600);
    try {
      await handle.appendFile(`${JSON.stringify(record)}\n`, "utf8");
      await handle.datasync();
    } finally {
      await handle.close();
    }
  });
}

/* ------------------------------------------------------------------ reading */

export async function readAll(file) {
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { items: [], corrupt: 0 };
    throw error;
  }
  const items = [];
  let corrupt = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) items.push(parsed);
      else corrupt += 1;
    } catch {
      corrupt += 1;
    }
  }
  return { items, corrupt };
}

/* --------------------------------------------------------------- references */

let known = null;

async function knownReferences() {
  if (!known) {
    const { items } = await readAll(FILES.requests);
    known = new Set(items.map((item) => item.reference).filter(Boolean));
  }
  return known;
}

export function resetReferenceCache() {
  known = null;
}

export async function createReference() {
  const taken = await knownReferences();
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const time = Date.now().toString(36).toUpperCase().slice(-5);
    const random = randomBytes(3).toString("hex").toUpperCase();
    const candidate = `RS-${time}-${random}`;
    if (!taken.has(candidate)) return candidate;
  }
  throw new Error("could not generate a unique reference");
}

export async function saveRequest(record) {
  await appendRecord(FILES.requests, record);
  (await knownReferences()).add(record.reference);
}

/* ----------------------------------------------------------------- statuses */

const sortByTime = (a, b) => String(a.at ?? "").localeCompare(String(b.at ?? ""));

/** Latest status event per reference. */
export function statusIndex(events) {
  const index = new Map();
  for (const event of [...events].sort(sortByTime)) {
    if (event?.reference && STATUS_KEYS.includes(event.status)) index.set(event.reference, event);
  }
  return index;
}

const withStatus = (record, index) => {
  const event = index.get(record.reference);
  return {
    ...record,
    status: event?.status ?? "new",
    statusLabel: STATUSES[event?.status ?? "new"],
    statusChangedAt: event?.at ?? null,
  };
};

const haystack = (record) =>
  [record.reference, record.data?.orgName, record.data?.city, record.data?.fullName, record.data?.role,
    record.data?.workshop, record.data?.item, record.data?.mobile, record.data?.orgType]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

export async function listRequests({ status, kind, q, from, to, page = 1, pageSize = 20 } = {}) {
  const [{ items: requests, corrupt: corruptRequests }, { items: events, corrupt: corruptEvents }] = await Promise.all([
    readAll(FILES.requests),
    readAll(FILES.events),
  ]);
  const index = statusIndex(events);
  const search = String(q ?? "").trim().toLowerCase();
  const searchDigits = digits(search);

  const enriched = requests.map((record) => withStatus(record, index));
  const counts = { all: enriched.length, ...Object.fromEntries(STATUS_KEYS.map((key) => [key, 0])) };
  for (const item of enriched) counts[item.status] += 1;

  const filtered = enriched.filter((item) => {
    if (status && item.status !== status) return false;
    if (kind && item.kind !== kind) return false;
    if (from && String(item.receivedAt).slice(0, 10) < from) return false;
    if (to && String(item.receivedAt).slice(0, 10) > to) return false;
    if (!search) return true;
    if (haystack(item).includes(search)) return true;
    if (searchDigits.length >= 3 && digits(haystack(item)).includes(searchDigits)) return true;
    return false;
  });

  filtered.sort((a, b) => String(b.receivedAt).localeCompare(String(a.receivedAt)) || String(b.reference).localeCompare(String(a.reference)));

  const size = Math.min(100, Math.max(1, Number(pageSize) || 20));
  const current = Math.max(1, Number(page) || 1);
  const start = (current - 1) * size;

  return {
    items: filtered.slice(start, start + size),
    total: filtered.length,
    page: current,
    pageSize: size,
    pages: Math.max(1, Math.ceil(filtered.length / size)),
    counts,
    corrupt: { requests: corruptRequests, events: corruptEvents },
  };
}

export async function getRequest(reference) {
  const [{ items: requests }, { items: events }] = await Promise.all([readAll(FILES.requests), readAll(FILES.events)]);
  const record = requests.find((item) => item.reference === reference);
  if (!record) return null;
  const history = events.filter((event) => event.reference === reference).sort(sortByTime);
  const index = statusIndex(events);
  return { record: withStatus(record, index), history };
}

/* ------------------------------------------------------------------- audit */

export async function recordAudit({ action, actor = "system", reference = null, ip = null, detail = null }) {
  await appendRecord(FILES.audit, {
    at: new Date().toISOString(),
    action,
    actor,
    reference,
    ip,
    detail,
  });
}

export async function listAudit({ page = 1, pageSize = 50 } = {}) {
  const { items, corrupt } = await readAll(FILES.audit);
  const sorted = [...items].sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const size = Math.min(200, Math.max(1, Number(pageSize) || 50));
  const current = Math.max(1, Number(page) || 1);
  const start = (current - 1) * size;
  return { items: sorted.slice(start, start + size), total: sorted.length, page: current, pageSize: size, corrupt };
}

/**
 * Applies a status change.
 *
 * @param {{reference: string, status: string, note?: string, actor: string,
 *          ip?: string|null, reopen?: boolean, expectedStatus?: string|null}} input
 *
 * `expectedStatus` is optimistic concurrency control: when the caller states the
 * status it based its decision on and the request has moved on since, the change
 * is refused (409 STALE) instead of overwriting someone else's decision.
 * @returns {Promise<{event: object, record: object, history: object[]}>}
 */
export async function changeStatus({ reference, status, note = "", actor, ip = null, reopen = false, expectedStatus = null }) {
  if (!STATUS_KEYS.includes(status)) throw storeError(422, "INVALID_STATUS");
  if (!String(actor ?? "").trim()) throw storeError(500, "MISSING_ACTOR");

  const cleanNote = String(note ?? "").trim().slice(0, 500);
  if ((NOTE_REQUIRED.has(status) || reopen) && !cleanNote) throw storeError(422, "NOTE_REQUIRED");

  return withLock(`request:${reference}`, async () => {
    const current = await getRequest(reference); // read inside the lock
    if (!current) throw storeError(404, "NOT_FOUND");

    const from = current.record.status;
    if (expectedStatus && expectedStatus !== from) throw storeError(409, "STALE");
    if (from === status) throw storeError(409, "UNCHANGED");

    let action = "transition";
    if (isTerminal(from)) {
      if (!reopen) throw storeError(409, "TERMINAL");
      if (status !== REOPEN_TARGET) throw storeError(422, "INVALID_REOPEN_TARGET");
      action = "reopened";
    } else if (!allowedTransitions(from).includes(status)) {
      throw storeError(422, "INVALID_TRANSITION");
    }

    const event = {
      reference,
      action,
      status,
      from,
      note: cleanNote,
      actor,
      ip,
      at: new Date().toISOString(),
    };
    // Durable append; a write failure rejects here and no success is reported.
    await appendRecord(FILES.events, event);
    await recordAudit({
      action: action === "reopened" ? "status_reopened" : "status_changed",
      actor,
      reference,
      ip,
      detail: { from, to: status, note: cleanNote || null },
    });

    const detail = await getRequest(reference);
    return { event, record: detail.record, history: detail.history };
  });
}

export async function stats() {
  const [{ items: requests }, { items: events }, { items: audit }] = await Promise.all([
    readAll(FILES.requests),
    readAll(FILES.events),
    readAll(FILES.audit),
  ]);
  const index = statusIndex(events);
  const byStatus = Object.fromEntries(STATUS_KEYS.map((key) => [key, 0]));
  for (const record of requests) byStatus[withStatus(record, index).status] += 1;
  return { requests: requests.length, events: events.length, auditEntries: audit.length, byStatus };
}
