/**
 * Maw3idi — Concurrency & Race-Condition Protection Utilities
 * 1. Per-slot async mutex (serializes concurrent writes for the same doctor+date+time)
 * 2. Idempotency-Key response cache (prevents duplicate bookings on flaky 3G/4G retries)
 * 3. Monotonic daily queue ticket allocator (prevents duplicate ticket numbers after cancellations)
 */

const slotLocks = new Map();
const idempotencyCache = new Map();

const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_IDEMPOTENCY_ENTRIES = 2000;

/**
 * Normalize slot key: doctorId::YYYY-MM-DD::HH:MM
 */
function buildSlotKey(doctorId, dateIso, time) {
  const doc = String(doctorId || 'doc-1').trim().toLowerCase();
  const iso = String(dateIso || '').trim();
  let t = String(time || '').trim().replace('h', ':');
  if (/^\d:\d\d$/.test(t)) t = '0' + t;
  return `${doc}::${iso}::${t}`;
}

/**
 * Execute an async critical section under a per-slot mutex lock.
 * Concurrent requests for DIFFERENT slots run in parallel with zero contention;
 * concurrent requests for the SAME slot are strictly serialized FIFO.
 */
async function withSlotLock(slotKey, fn) {
  const prev = slotLocks.get(slotKey) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });

  const chained = prev.then(() => current);
  slotLocks.set(slotKey, chained);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    // Clean up map entry if no newer waiter is queued behind us
    if (slotLocks.get(slotKey) === chained) {
      slotLocks.delete(slotKey);
    }
  }
}

/**
 * Retrieve cached response for an Idempotency-Key (if still fresh)
 */
function getIdempotentResponse(key) {
  if (!key) return null;
  const cleanKey = String(key).trim().slice(0, 128);
  if (!cleanKey) return null;
  const entry = idempotencyCache.get(cleanKey);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    idempotencyCache.delete(cleanKey);
    return null;
  }
  return entry;
}

/**
 * Store response for an Idempotency-Key with bounded memory & TTL
 */
function setIdempotentResponse(key, status, body) {
  if (!key) return;
  const cleanKey = String(key).trim().slice(0, 128);
  if (!cleanKey) return;

  if (idempotencyCache.size >= MAX_IDEMPOTENCY_ENTRIES) {
    const now = Date.now();
    for (const [k, v] of idempotencyCache.entries()) {
      if (now > v.expiresAt) idempotencyCache.delete(k);
    }
    if (idempotencyCache.size >= MAX_IDEMPOTENCY_ENTRIES) {
      const oldestKey = idempotencyCache.keys().next().value;
      if (oldestKey) idempotencyCache.delete(oldestKey);
    }
  }

  idempotencyCache.set(cleanKey, {
    status,
    body,
    expiresAt: Date.now() + IDEMPOTENCY_TTL_MS
  });
}

/**
 * Allocate the next strictly increasing daily queue ticket rank for a doctor.
 * Uses MAX(existing rank / ticket number) + 1 instead of array.length + 1 so
 * cancellations or deletions never cause duplicate ticket numbers.
 */
function allocateDailyTicket(db, doctorId, doctorName, targetDateIso) {
  const currentQueue = db.get('queue') || [];
  let maxRank = 0;

  for (const q of currentQueue) {
    const matchDoc =
      (doctorId && q.doctorId === doctorId) ||
      (doctorName && q.doctor === doctorName);
    if (!matchDoc) continue;

    const qDate =
      q.dateIso ||
      (q.createdAt ? String(q.createdAt).slice(0, 10) : null) ||
      (q.uuid
        ? (() => {
            const ts = parseInt(String(q.uuid).replace(/\D/g, ''), 10);
            return ts ? new Date(ts).toISOString().slice(0, 10) : null;
          })()
        : null);
    if (qDate !== targetDateIso) continue;

    const numericRank =
      Number(q.rank) ||
      parseInt(String(q.ticket || q.ticketNumber || '').replace(/\D/g, ''), 10) ||
      0;
    if (numericRank > maxRank) maxRank = numericRank;
  }

  const nextRank = maxRank + 1;
  return {
    nextRank,
    ticketStr: `N° ${String(nextRank).padStart(2, '0')}`
  };
}

module.exports = {
  buildSlotKey,
  withSlotLock,
  getIdempotentResponse,
  setIdempotentResponse,
  allocateDailyTicket
};
