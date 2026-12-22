import { RETIRED_WORKSPACE_ID, retargetLedgerRecord } from './ledger.js'
import { contextTimeKey, extractUsageEvent, pickPricingTime, touchContextTimes, workspacePathKey } from './usage-core.js'

const RECONCILE_INTERVAL_MS = 120000
const RECONCILE_HINT_DELAY_MS = 3000
const WORKSPACE_SYNC_DEBOUNCE_MS = 300
// The registry event is a fast path, not a guarantee: a change that lands while a
// baseline runs used to be dropped outright, and a missed event left the plugin
// stale until the next restart. The (in-memory) registry list is polled as well.
const WORKSPACE_PROBE_INTERVAL_MS = 30000
// 每周二 03:00 之后冻结「上周一 00:00 之前」的会话：之后启动不再读取这些
// 日志，直接用账本数据。会话出现新事件时会自动解冻。
const FREEZE_CHECK_INTERVAL_MS = 30 * 60 * 1000
const FREEZE_DUE_HOUR = 3

// Events that can carry usage or turn data. foldEvents filters by this set and
// the session/event handler admits only this set to the billed pipeline; both
// used to spell the same five types out separately, which is how the live cursor
// drifted out of sync with the fold. Every other event type still advances the
// seq cursor (see advanceLiveCursor) but never touches billed aggregates.
const BILLED_TYPES = new Set([
  'turn/end',
  'assistant/message',
  'assistant/chunk',
  'request/context',
  'request/header',
])

export function createSessionSync(host) {
  const { ctx, state } = host
  const { sessionPersistence } = host.services
  const {
    validEventTime,
    identityFromRoute,
    identityFromMessage,
    coerceIdentity,
    addTurn,
    addUsage,
    resetAggregationState,
  } = host.aggregation
  const { beginSync, noteSyncError, markStatsChanged } = host
  const {
    sessionEvents,
    buildLedgerRecord,
    applyLedgerRecord,
    storeLedgerRecord,
    replaceLedgerRecord,
    persistLedgerRecord,
    drainLedgerWrites,
    nextLedgerRevision,
  } = host.ledger
  const backfillUnpricedCosts = (...args) => host.pricing.backfillUnpricedCosts(...args)
  const reconcileTemporalPricing = (...args) => host.pricing.reconcileTemporalPricing(...args)
  const safeContextTimeout = async (ms) => {
    if (state.disposed) return false
    try {
      await ctx.timeout(ms)
      return !state.disposed
    } catch (err) {
      if (!state.disposed) console.error('[all-usage] context timer unavailable:', err)
      return false
    }
  }

  function foldEvent(wsId, time, type, data, sid, seq, materialization = 'live') {
    if ((type === 'turn/end' || type === 'assistant/message' || type === 'assistant/chunk') && !validEventTime(time)) return
    if (type === 'request/context') {
      state.sessionModel.set(sid, identityFromRoute(data, state.sessionModel.get(sid)))
      if (validEventTime(time)) {
        let times = state.sessionContextTimes.get(sid)
        if (times === undefined) { times = new Map(); state.sessionContextTimes.set(sid, times) }
        touchContextTimes(times, contextTimeKey(data && data.turn, data && data.step), time)
      }
    } else if (type === 'request/header') {
      state.sessionModel.set(sid, identityFromRoute(data, state.sessionModel.get(sid)))
    } else if (type === 'turn/end') {
      addTurn(wsId, time, sid, data && typeof data.turn === 'number' ? data.turn : null, state.sessionModel.get(sid), materialization, seq)
    } else if (type === 'assistant/message' || type === 'assistant/chunk') {
      const usageEvent = extractUsageEvent({ type, time, data, seq })
      if (usageEvent === null) return
      const identity = usageEvent.kind === 'message' ? identityFromMessage(data, state.sessionModel.get(sid)) : coerceIdentity(state.sessionModel.get(sid))
      state.sessionModel.set(sid, identity)
      const pricing = pickPricingTime(state.sessionContextTimes.get(sid), time, usageEvent.turn, usageEvent.step)
      addUsage(wsId, time, usageEvent.usage, identity, sid, data, seq, materialization, pricing.time, pricing.source)
    }
  }
  function foldEvents(wsId, events, fromSeq, sid, materialization = 'scan') {
    // Full folds keep their callers responsible for atomicity: runBaseline and
    // syncLiveSession remove the session's old usage/turn/context/identity
    // first when the snapshot is authoritative (see rebuildSession below), so
    // usage deleted by a history rewrite disappears from the aggregate.
    for (const ev of events) {
      if (fromSeq !== undefined) {
        const s = typeof ev.seq === 'number' ? ev.seq : -1
        if (s <= fromSeq) continue
      }
      if (BILLED_TYPES.has(ev.type)) foldEvent(wsId, ev.time, ev.type, ev.data, sid, ev.seq, materialization)
    }
  }
  function lastSeqOf(events) {
    let last = -1
    for (const ev of events) {
      const s = Number.isSafeInteger(ev.seq) ? ev.seq : -1
      if (s > last) last = s
    }
    return last
  }
  function sequenceProfile(events) {
    let previous = -1
    let last = -1
    let nonMonotonic = false
    let hasInvalid = false
    for (const ev of events) {
      const seq = ev && Number.isSafeInteger(ev.seq) && ev.seq >= 0 ? ev.seq : -1
      if (seq < 0) { hasInvalid = true; continue }
      if (seq <= previous) nonMonotonic = true
      previous = seq
      if (seq > last) last = seq
    }
    return { lastSeq: last, nonMonotonic, hasInvalid }
  }
  function enqueue(sid, task) {
    const prev = state.chains.get(sid) || Promise.resolve()
    const next = prev.then(() => task(), () => task())
    state.chains.set(sid, next)
    const cleanup = () => { if (state.chains.get(sid) === next) state.chains.delete(sid) }
    void next.then(cleanup, cleanup)
    return next
  }
  function markLedgerDirty(sid) {
    if (typeof sid !== 'string' || sid === '') return
    state.ledgerDirtySessions.add(sid)
    state.ledgerDirtyEpochs.set(sid, (state.ledgerDirtyEpochs.get(sid) || 0) + 1)
  }
  function buildWorkspaceSnapshot(workspaces) {
    const wsMeta = new Map()
    const pathIndex = new Map()
    const memberOf = new Map()
    for (const w of workspaces) {
      const id = w && w.id
      const path = w && typeof w.path === 'string' ? w.path : ''
      const title = w && typeof w.title === 'string' ? w.title : ''
      if (id === undefined) continue
      wsMeta.set(id, { id, title, path })
      if (path !== '') pathIndex.set(workspacePathKey(path), id)
      if (w && Array.isArray(w.sessionIds)) {
        for (const sid of w.sessionIds) memberOf.set(sid, id)
      }
    }
    return { wsMeta, pathIndex, memberOf }
  }
  function installWorkspaceSnapshot(next) {
    let metadataChanged = state.wsMeta.size !== next.wsMeta.size || state.pathIndex.size !== next.pathIndex.size || state.memberOf.size !== next.memberOf.size
    if (!metadataChanged) {
      for (const [id, value] of next.wsMeta) {
        const previous = state.wsMeta.get(id)
        if (previous === undefined || previous.title !== value.title || previous.path !== value.path) { metadataChanged = true; break }
      }
    }
    if (!metadataChanged) {
      for (const [path, id] of next.pathIndex) if (state.pathIndex.get(path) !== id) { metadataChanged = true; break }
    }
    if (!metadataChanged) {
      for (const [sid, id] of next.memberOf) if (state.memberOf.get(sid) !== id) { metadataChanged = true; break }
    }
    state.wsMeta.clear()
    state.pathIndex.clear()
    state.memberOf.clear()
    for (const [id, value] of next.wsMeta) state.wsMeta.set(id, value)
    for (const [path, id] of next.pathIndex) state.pathIndex.set(path, id)
    for (const [sid, id] of next.memberOf) state.memberOf.set(sid, id)
    if (metadataChanged) markStatsChanged('metadata')
    return metadataChanged
  }
  function workspaceForCwd(cwd) {
    if (typeof cwd !== 'string' || cwd === '') return undefined
    return state.pathIndex.get(workspacePathKey(cwd))
  }
  // DSH 0.1.5 replaced \`sessionPersistence.listSnapshots()\` with \`list()\`; both
  // return per-session \`{ header, revision }\` rows. Without a revision the
  // ledger-reuse fast path never fires, so every baseline re-reads every log.
  async function loadSessionRevisions() {
    const source = sessionPersistence
    if (source === undefined || source === null) return null
    const read = typeof source.list === 'function'
      ? () => source.list()
      : (typeof source.listSnapshots === 'function' ? () => source.listSnapshots() : null)
    if (read === null) return null
    const rows = await read()
    if (!Array.isArray(rows)) return null
    const revisions = new Map()
    for (const row of rows) {
      const rid = row && row.header && typeof row.header.id === 'string' ? row.header.id : undefined
      if (rid !== undefined && row && typeof row.revision === 'string') revisions.set(rid, row.revision)
    }
    return revisions
  }
  function wsForLiveSession(session, sid) {
    let wsId = state.memberOf.get(sid)
    if (wsId !== undefined) return wsId
    const header = session && session.header
    const cwd = header && typeof header.cwd === 'string' ? header.cwd : ''
    wsId = workspaceForCwd(cwd)
    if (wsId !== undefined) state.memberOf.set(sid, wsId)
    return wsId
  }
  function cancelLiveResync(sid) {
    const timer = state.liveResyncTimers.get(sid)
    if (timer !== undefined) {
      clearTimeout(timer)
      state.liveResyncTimers.delete(sid)
    }
    state.liveResyncAttempts.delete(sid)
    state.liveResyncPending.delete(sid)
  }
  function scheduleLiveResync(sid, wsId, generation) {
    if (state.disposed || generation !== state.aggregationGeneration || !state.liveResyncPending.has(sid) || state.liveResyncTimers.has(sid)) return
    const attempt = state.liveResyncAttempts.get(sid) || 0
    const delay = Math.min(30000, 1000 * Math.pow(2, Math.min(attempt, 5)))
    const timer = setTimeout(() => {
      state.liveResyncTimers.delete(sid)
      if (state.disposed || generation !== state.aggregationGeneration || !state.liveResyncPending.has(sid)) return
      void enqueue(sid, () => resyncLiveSession(sid, wsId, generation))
    }, delay)
    state.liveResyncTimers.set(sid, timer)
    if (timer && typeof timer.unref === 'function') timer.unref()
  }
  function foldLiveFallback(sid, wsId, event) {
    if (event === null || event === undefined) return
    const seq = Number.isSafeInteger(event.seq) && event.seq >= 0 ? event.seq : -1
    foldEvent(wsId, event.time, event.type, event.data, sid, seq, 'live')
    if (seq >= 0) {
      const current = state.sessionSeq.get(sid)
      if (current === undefined || seq > current) state.sessionSeq.set(sid, seq)
    }
    state.sessionCount.add(sid)
  }
  async function syncLiveSession(sid, wsId, event, generation) {
    try {
      const snap = await ctx.sessionQuery.readSession(sid)
      if (state.disposed || generation !== state.aggregationGeneration) return true
      if (snap && Array.isArray(snap.events)) {
        const snapshotLast = lastSeqOf(snap.events)
        const snapshotProfile = sequenceProfile(snap.events)
        const eventSeq = event === null || event === undefined ? -1 : (Number.isSafeInteger(event.seq) && event.seq >= 0 ? event.seq : -1)
        // The snapshot may replace the session only when it is provably
        // complete AND it already contains the triggering event: a timer / full
        // resync (no event), or an explicitly contained, monotonic event
        // stream. A snapshot that merely has a higher tail than the event is
        // NOT proof — the event could be a live append the snapshot missed (or
        // the snapshot could have been rewritten without it), so the event is
        // upserted and the session stays pending for a follow-up alignment.
        // Events without a usable seq never trigger a destructive replacement.
        const containsEvent = event !== null && event !== undefined && eventSeq >= 0 && snap.events.some((candidate) => candidate && Number.isSafeInteger(candidate.seq) && candidate.seq === eventSeq)
        const authoritative = event === null || event === undefined ? true : eventSeq < 0 ? false : containsEvent && !snapshotProfile.nonMonotonic && !snapshotProfile.hasInvalid
        if (authoritative) {
          host.aggregation.removeSession(sid)
          // The authoritative snapshot is the new truth for both the in-memory
          // aggregate and the durable ledger: rebuild the record from scratch
          // and persist it, so a restart after a live history rewrite cannot
          // resurrect usage that the snapshot deleted.
          const rebuiltRecord = buildLedgerRecord({ id: sid, events: snap.events }, wsId, 'scan', undefined, null, true)
          if (rebuiltRecord !== null) {
            const canonical = replaceLedgerRecord(rebuiltRecord)
            if (canonical === rebuiltRecord) {
              void persistLedgerRecord(rebuiltRecord).then(() => {
                if (state.ledgerWriteFailedSessions && state.ledgerWriteFailedSessions.has(sid)) {
                  console.error('[all-usage] authoritative resync ledger persist failed; session stays dirty:', sid)
                  noteSyncError('resync-ledger-persist-failed')
                }
              })
            }
          }
        }
        foldEvents(wsId, snap.events, undefined, sid, 'live')
        let nextLast = snapshotLast
        const needsFollowup = !authoritative && event !== null && event !== undefined
        if (needsFollowup) {
          foldLiveFallback(sid, wsId, event)
          const current = state.sessionSeq.get(sid)
          nextLast = Math.max(nextLast, current === undefined ? -1 : current)
        }
        state.sessionSeq.set(sid, nextLast)
        state.sessionCount.add(sid)
        if (needsFollowup) {
          // The snapshot is behind: keep the pending flag so the follow-up
          // resync realigns the cursor once the missing history arrives.
          scheduleLiveResync(sid, wsId, generation)
        } else {
          state.liveResyncPending.delete(sid)
          cancelLiveResync(sid)
        }
        return true
      }
    } catch (err) {
      // Keep the event as a fallback and retry a complete session state.sync later.
    }
    return false
  }
  async function resyncLiveSession(sid, wsId, generation) {
    if (state.disposed || generation !== state.aggregationGeneration || !state.liveResyncPending.has(sid)) return
    if (await syncLiveSession(sid, wsId, null, generation)) return
    state.liveResyncAttempts.set(sid, (state.liveResyncAttempts.get(sid) || 0) + 1)
    scheduleLiveResync(sid, wsId, generation)
  }
  async function processLiveEvent(sid, wsId, event, generation = state.aggregationGeneration) {
    if (state.disposed || generation !== state.aggregationGeneration) return
    const seq = Number.isSafeInteger(event.seq) ? event.seq : -1
    const last = state.sessionSeq.get(sid)
    const needsSync = last === undefined || state.liveResyncPending.has(sid) || (seq >= 0 && seq > last + 1)
    if (needsSync) {
      state.liveResyncPending.add(sid)
      if (await syncLiveSession(sid, wsId, event, generation)) return
      foldLiveFallback(sid, wsId, event)
      state.liveResyncAttempts.set(sid, (state.liveResyncAttempts.get(sid) || 0) + 1)
      scheduleLiveResync(sid, wsId, generation)
      return
    }
    if (seq < 0) {
      foldLiveFallback(sid, wsId, event)
      return
    }
    if (seq <= last) return
    foldLiveFallback(sid, wsId, event)
  }
  // Cursor-only path for event types that carry no usage/turn data. The cursor
  // decides whether the next billed event needs a full read, so these
  // events must advance it or the filter itself manufactures a gap. The gap
  // check stays: a real hole (dropped delivery, stalled bus, external write) is
  // still handed back to processLiveEvent, which owns the authoritative recovery.
  async function advanceLiveCursor(sid, wsId, event, generation) {
    if (state.disposed || generation !== state.aggregationGeneration) return
    const seq = Number.isSafeInteger(event.seq) && event.seq >= 0 ? event.seq : -1
    if (seq < 0) return
    const last = state.sessionSeq.get(sid)
    // No cursor yet: the session may predate this plugin start. Leave the cursor
    // alone and let the first billed event (or the baseline) initialize it.
    if (last === undefined || seq <= last) return
    if (seq > last + 1) {
      await processLiveEvent(sid, wsId, event, generation)
      return
    }
    state.sessionSeq.set(sid, seq)
  }

  // ---------- weekly freeze ----------
  function localWeekStart(now) {
    const sinceMonday = (now.getDay() + 6) % 7
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() - sinceMonday)
  }
  function freezeCutoff(now) {
    const start = localWeekStart(now)
    start.setDate(start.getDate() - 7)
    return start.getTime()
  }
  function freezeDueAt(now) {
    const start = localWeekStart(now)
    const due = new Date(start)
    due.setDate(start.getDate() + 1)
    due.setHours(FREEZE_DUE_HOUR, 0, 0, 0)
    return due
  }
  function freezeWeekKey(now) {
    const due = freezeDueAt(now)
    return `${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, '0')}-${String(due.getDate()).padStart(2, '0')}`
  }
  function latestRecordTime(record) {
    let latest = -Infinity
    for (const item of record.usage) if (Number.isFinite(item.time) && item.time > latest) latest = item.time
    for (const turn of record.turns) if (Number.isFinite(turn.time) && turn.time > latest) latest = turn.time
    return latest
  }
  function unfreezeLedgerRecord(sid) {
    const record = state.ledgerRecords.get(sid)
    if (record === undefined || record.frozenAt === undefined) return
    delete record.frozenAt
    delete record.frozenThrough
    record.updatedAt = nextLedgerRevision()
    state.ledgerRecords.set(sid, record)
    void persistLedgerRecord(record)
    markStatsChanged('scan')
  }
  async function freezeOldSessions(cutoffMs) {
    if (state.disposed) return 0
    let frozen = 0
    for (const [sid, record] of state.ledgerRecords) {
      if (record === null || record === undefined || record.frozenAt !== undefined) continue
      if (record.needsUpgrade === true || record.rebuildRequired !== undefined) continue
      if (typeof record.workspaceId !== 'string' || !state.wsMeta.has(record.workspaceId)) continue
      if (record.usage.length === 0 && record.turns.length === 0) continue
      if (!(latestRecordTime(record) < cutoffMs)) continue
      record.frozenAt = Date.now()
      record.frozenThrough = cutoffMs
      record.updatedAt = nextLedgerRevision()
      state.ledgerRecords.set(sid, record)
      void persistLedgerRecord(record)
      frozen += 1
    }
    if (frozen > 0) {
      await drainLedgerWrites()
      if (!state.disposed) {
        markStatsChanged('scan')
        console.info(`[all-usage] froze ${frozen} sessions older than ${new Date(cutoffMs).toISOString()}`)
      }
    }
    return frozen
  }
  async function maybeFreeze() {
    if (state.disposed || !state.scan.done) return 0
    const now = new Date()
    const key = freezeWeekKey(now)
    if (state.lastFreezeWeek === key) return 0
    if (now.getTime() < freezeDueAt(now).getTime()) return 0
    const frozen = await freezeOldSessions(freezeCutoff(now))
    state.lastFreezeWeek = key
    return frozen
  }
  function scheduleFreezeTimer() {
    if (state.disposed || state.freezeTimer !== null) return
    state.freezeTimer = setTimeout(() => {
      state.freezeTimer = null
      if (state.disposed) return
      void maybeFreeze()
        .catch((err) => { if (!state.disposed) console.error('[all-usage] weekly freeze failed:', err) })
        .finally(() => scheduleFreezeTimer())
    }, FREEZE_CHECK_INTERVAL_MS)
    if (state.freezeTimer && typeof state.freezeTimer.unref === 'function') state.freezeTimer.unref()
  }

  // ---------- durable usage ledger ----------
  function scheduleNativeBaselineRetry(generation, delay) {
    if (state.disposed || state.baselineFallbackTimer !== null) return
    state.baselineFallbackTimer = setTimeout(() => {
      state.baselineFallbackTimer = null
      if (!state.disposed && generation === state.aggregationGeneration && !state.scan.started && !state.scan.done) void runBaseline(generation)
    }, delay)
    if (state.baselineFallbackTimer && typeof state.baselineFallbackTimer.unref === 'function') state.baselineFallbackTimer.unref()
  }
  function scheduleBaselineRetry(generation = state.aggregationGeneration) {
    if (state.disposed || state.baselineRetryScheduled || state.scan.done || generation !== state.aggregationGeneration) return
    state.baselineRetryScheduled = true
    const delay = state.baselineRetryDelay
    state.baselineRetryDelay = Math.min(state.baselineRetryDelay * 2, 30000)
    void safeContextTimeout(delay).then((ready) => {
      if (generation !== state.aggregationGeneration) return undefined
      state.baselineRetryScheduled = false
      if (ready && !state.scan.started && !state.scan.done) return runBaseline(generation)
      if (!ready && !state.disposed) scheduleNativeBaselineRetry(generation, delay)
      return undefined
    })
  }
  function scanOneSession(sid, record, wsId, generation, snapshots) {
    return enqueue(sid, async () => {
      if (state.disposed || generation !== state.aggregationGeneration) return
      try {
        if (state.sessionSeq.has(sid) && !state.liveResyncPending.has(sid)) return
        // v1.0.8: when the persisted log revision is unchanged since the last ledger
        // write, the whole readSession (full event transfer) is skipped — the ledger
        // record is applied directly and the live feed keeps catching new events.
        const previousRecord = state.ledgerRecords.get(sid)
        const revision = snapshots === null ? undefined : snapshots.get(sid)
        // 冻结的旧会话不再读取日志（即使 revision 变了）；出现新事件时由
        // session/event 解冻，避免漏掉被重新打开的历史会话。
        if (!state.liveResyncPending.has(sid) && previousRecord !== undefined && previousRecord.frozenAt !== undefined && previousRecord.needsUpgrade !== true && previousRecord.rebuildRequired === undefined && previousRecord.workspaceId === wsId) {
          state.sync.sessionsFrozen = (state.sync.sessionsFrozen || 0) + 1
          applyLedgerRecord(previousRecord, 'ledger-frozen')
          state.sessionSeq.set(sid, previousRecord.lastSeq)
          state.sessionCount.add(sid)
          markStatsChanged('scan')
          return
        }
        if (!state.liveResyncPending.has(sid) && previousRecord !== undefined && previousRecord.needsUpgrade !== true && previousRecord.rebuildRequired === undefined && previousRecord.workspaceId === wsId && typeof previousRecord.lastRevision === 'string' && typeof revision === 'string' && revision === previousRecord.lastRevision) {
          state.sync.sessionsSkippedByRevision += 1
          applyLedgerRecord(previousRecord, 'ledger-reuse')
          state.sessionSeq.set(sid, previousRecord.lastSeq)
          state.sessionCount.add(sid)
          markStatsChanged('scan')
          return
        }
        state.sync.sessionsRead += 1
        markStatsChanged('scan')
        const snap = await ctx.sessionQuery.readSession(sid)
        if (state.disposed || generation !== state.aggregationGeneration) return
        if (snap && Array.isArray(snap.events)) {
          // v1.0.7: incremental seed — the durable ledger doubles as a per-session
          // cursor (cc-switch session_log_sync mtime+offset parity). An unchanged
          // session applies its canonical record directly and never re-folds;
          // a changed session seeds the previous record once, then folds only the
          // new tail (previously every listed session was re-read and fully rebuilt).
          const sequence = sequenceProfile(snap.events)
          const currentLastSeq = sequence.lastSeq
          const previous = state.ledgerRecords.get(sid)
          const canFoldTail = previous !== undefined && previous.needsUpgrade !== true && previous.rebuildRequired === undefined && previous.workspaceId === wsId && !sequence.nonMonotonic && !sequence.hasInvalid && previous.lastSeq >= 0 && currentLastSeq > previous.lastSeq
          if (canFoldTail) {
            applyLedgerRecord(previous, 'ledger-reuse')
            foldEvents(wsId, snap.events, previous.lastSeq, sid, 'scan')
          } else {
            // A changed revision with no new tail may still contain a replacement;
            // rebuild from the complete read instead of trusting lastSeq alone.
            foldEvents(wsId, snap.events, undefined, sid, 'scan')
          }
          const ledger = buildLedgerRecord({ id: sid, header: record.header, events: snap.events }, wsId, 'scan', revision, previous, !sequence.hasInvalid)
          const canonical = ledger === null ? state.ledgerRecords.get(sid) : (canFoldTail ? storeLedgerRecord(ledger) : replaceLedgerRecord(ledger))
          if (canonical === ledger) {
            void persistLedgerRecord(ledger)
          }
          const observedLastSeq = state.sessionSeq.get(sid)
          const nextLastSeq = Math.max(currentLastSeq, observedLastSeq === undefined ? -1 : observedLastSeq)
          state.sessionSeq.set(sid, nextLastSeq)
          state.sessionCount.add(sid)
          if (observedLastSeq === undefined || observedLastSeq <= currentLastSeq) cancelLiveResync(sid)
          else scheduleLiveResync(sid, wsId, generation)
        }
      } catch (err) {
        if (generation !== state.aggregationGeneration) return
        state.sync.sessionsFailed += 1
        state.scan.failed += 1
        noteSyncError('session-read-failed')
        const saved = state.ledgerRecords.get(sid)
        if (saved !== undefined) {
          applyLedgerRecord(saved, 'ledger-recovery')
          if (saved.turns.length > 0 || saved.usage.length > 0) state.sync.sessionsRestoredFromLedger += 1
          state.sessionSeq.set(sid, -1)
          state.sessionCount.add(sid)
        } else {
          state.sessionSeq.set(sid, -1)
        }
      } finally {
        if (generation === state.aggregationGeneration) {
          state.scan.scanned += 1
          markStatsChanged('scan')
        }
      }
    })
  }

  async function runBaseline(generation = state.aggregationGeneration) {
    if (state.scan.started || state.disposed || generation !== state.aggregationGeneration) return
    state.scan.started = true
    beginSync()
    await Promise.all([state.ledgerReady, state.pricingReady])
    if (state.disposed || generation !== state.aggregationGeneration) return
    let setupFailed = false
    try {
      const workspaces = ctx.workspaceRegistry.list()
      installWorkspaceSnapshot(buildWorkspaceSnapshot(workspaces))
    } catch (err) {
      console.error('[all-usage] workspace list failed:', err)
      setupFailed = true
      noteSyncError('workspace-list-failed')
    }
    let records = null
    try {
      records = await ctx.sessionQuery.listSessions()
    } catch (err) {
      console.error('[all-usage] session list failed:', err)
      if (state.disposed || generation !== state.aggregationGeneration) return
      noteSyncError('session-list-failed')
    }
    if (state.disposed || generation !== state.aggregationGeneration) return
    // v1.0.8: cheap per-session change signal (header line + stat, no full-log read)
    let snapshots = null
    try {
      const revisions = await loadSessionRevisions()
      if (state.disposed || generation !== state.aggregationGeneration) return
      if (revisions !== null) {
        state.sync.persistenceSnapshotsAvailable = true
        snapshots = revisions
      }
    } catch (err) {
      console.error('[all-usage] session persistence snapshots unavailable:', err)
      if (state.disposed || generation !== state.aggregationGeneration) return
      state.sync.persistenceSnapshotsAvailable = false
      markStatsChanged('scan')
    }
    if (state.disposed || generation !== state.aggregationGeneration) return
    if (setupFailed || !Array.isArray(records)) {
      // A transient registry failure must not be reported as a completed empty state.scan.
      state.scan.started = false
      markStatsChanged('scan')
      scheduleBaselineRetry(generation)
      return
    }
    state.scan.total = records.length
    state.sync.sessionsTotal = records.length
    markStatsChanged('scan')
    const listedSessionIds = new Set()
    for (const record of records) {
      if (record === undefined || record === null || record.header === undefined) continue
      const sid = record.header.id
      const cwd = typeof record.header.cwd === 'string' ? record.header.cwd : ''
      const wsId = workspaceForCwd(cwd)
      if (sid !== undefined && wsId !== undefined) listedSessionIds.add(sid)
    }
    for (const [sid, record] of state.ledgerRecords) {
      if (!listedSessionIds.has(sid)) {
        // Recorded usage survives deletion. A session whose workspace, cwd or
        // log is gone still counts from its ledger row; only legacy synthetic
        // rows, which never belonged to a registered workspace, stay excluded.
        if (typeof record.workspaceId === 'string' && record.workspaceId.startsWith('unregistered:')) continue
        // Usage from a workspace that is no longer registered is summed into the
        // shared deleted bucket, so history survives without a row per dead
        // workspace. The stored row keeps its original workspace id and cwd.
        const retired = typeof record.workspaceId !== 'string' || !state.wsMeta.has(record.workspaceId)
        const carriesUsage = record.turns.length > 0 || record.usage.length > 0
        // An empty row must not advertise a bucket that holds nothing.
        if (retired && carriesUsage) state.retiredBucketUsed = true
        applyLedgerRecord(retired ? retargetLedgerRecord(record) : record, retired ? 'ledger-retired' : 'ledger-recovery')
        if (carriesUsage) state.sync.sessionsRestoredFromLedger += 1
      }
    }
    if (state.sync.sessionsRestoredFromLedger > 0) markStatsChanged('scan')
    for (const record of records) {
      if (state.disposed || generation !== state.aggregationGeneration) return
      if (record === undefined || record === null || record.header === undefined) {
        state.scan.scanned += 1
        markStatsChanged('scan')
        continue
      }
      const sid = record.header.id
      const cwd = typeof record.header.cwd === 'string' ? record.header.cwd : ''
      const wsId = workspaceForCwd(cwd)
      if (sid === undefined || wsId === undefined) {
        state.scan.scanned += 1
        markStatsChanged('scan')
        continue
      }
      listedSessionIds.add(sid)
      await scanOneSession(sid, record, wsId, generation, snapshots)
      if (!(await safeContextTimeout(0))) {
        state.scan.started = false
        noteSyncError('baseline-yield-unavailable')
        scheduleBaselineRetry(generation)
        return
      }
    }
    if (state.disposed || generation !== state.aggregationGeneration) return
    await drainLedgerWrites()
    if (state.disposed || generation !== state.aggregationGeneration) return
    const costBackfill = backfillUnpricedCosts()
    if (costBackfill.priced > 0) {
      await drainLedgerWrites()
      markStatsChanged('pricing')
    }
    if (state.disposed || generation !== state.aggregationGeneration) return
    const temporalReconcile = reconcileTemporalPricing()
    if (temporalReconcile.reconciled > 0) {
      await drainLedgerWrites()
      markStatsChanged('pricing')
    }
    if (state.disposed || generation !== state.aggregationGeneration) return
    state.knownSessionIds.clear()
    for (const sid of listedSessionIds) state.knownSessionIds.add(sid)
    state.scan.done = true
    if (state.workspaceSyncDeferred) {
      state.workspaceSyncDeferred = false
      scheduleWorkspaceSync()
    }
    state.sync.lastCompletedAt = Date.now()
    if (state.sync.sessionsFailed === 0) {
      state.sync.lastErrorAt = 0
      state.sync.lastErrorCode = null
    }
    markStatsChanged('scan')
    // 周二基线完成后立即尝试一次归档，之后由 scheduleFreezeTimer 周期检查。
    void maybeFreeze().catch((err) => { if (!state.disposed) console.error('[all-usage] weekly freeze failed:', err) })
    if (state.reconcilePending) scheduleReconcileHint()
  }

  function scheduleWorkspaceSync() {
    if (state.disposed) return
    if (state.workspaceSyncTimer !== null) return
    state.workspaceSyncTimer = setTimeout(() => {
      state.workspaceSyncTimer = null
      if (!state.disposed) void runWorkspaceSync()
    }, WORKSPACE_SYNC_DEBOUNCE_MS)
    if (state.workspaceSyncTimer && typeof state.workspaceSyncTimer.unref === 'function') state.workspaceSyncTimer.unref()
  }
  async function runWorkspaceSync() {
    if (state.disposed) return
    if (state.workspaceSyncInFlight) {
      state.workspaceSyncPending = true
      return
    }
    state.workspaceSyncInFlight = true
    state.sync.workspaceSyncRuns += 1
    try {
      await synchronizeWorkspaceRegistry()
    } catch (err) {
      console.error('[all-usage] workspace synchronize failed:', err)
      noteSyncError('workspace-sync-failed')
    } finally {
      state.workspaceSyncInFlight = false
      if (state.workspaceSyncPending) {
        state.workspaceSyncPending = false
        scheduleWorkspaceSync()
      }
    }
  }
  async function synchronizeWorkspaceRegistry() {
    if (state.disposed) return
    // A registry change that lands while a baseline is running used to be
    // dropped outright, which is why a new workspace could stay invisible until
    // the next restart. Remember it and re-run once the scan settles.
    if (!state.scan.done) {
      state.workspaceSyncDeferred = true
      state.sync.workspaceSyncDeferred += 1
      return
    }
    let workspaces
    try {
      workspaces = ctx.workspaceRegistry.list()
    } catch (err) {
      console.error('[all-usage] workspace list failed:', err)
      noteSyncError('workspace-list-failed')
      return
    }
    const next = buildWorkspaceSnapshot(workspaces)
    const removedWs = new Set()
    for (const id of state.wsMeta.keys()) if (!next.wsMeta.has(id)) removedWs.add(id)
    const addedWs = new Set()
    for (const id of next.wsMeta.keys()) if (!state.wsMeta.has(id)) addedWs.add(id)
    state.sync.workspaceSyncAdded += addedWs.size
    state.sync.workspaceSyncRemoved += removedWs.size
    // Reuse path: no membership change — metadata only, zero rescan.
    if (removedWs.size === 0 && addedWs.size === 0) {
      installWorkspaceSnapshot(next)
      return
    }
    // Retire path: a deregistered workspace keeps everything it recorded. The
    // ledger's promise is that flushed usage survives deletion, so sessions are
    // re-applied under the shared deleted bucket instead of being subtracted and
    // dropped. New sessions still cannot enter the workspace: pathIndex only
    // ever carries registered workspaces, so workspaceForCwd() no longer
    // resolves its cwd and the scan skips it.
    if (removedWs.size > 0) {
      const retiredSids = new Set()
      for (const [sid, record] of state.ledgerRecords) {
        if (record === null || record === undefined || !removedWs.has(record.workspaceId)) continue
        retiredSids.add(sid)
      }
      for (const [sid, id] of state.memberOf) if (removedWs.has(id)) retiredSids.add(sid)
      let moved = 0
      for (const sid of retiredSids) {
        if (typeof sid !== 'string' || sid === '') continue
        // Re-key the live aggregate first: usage folded from the feed but not yet
        // persisted has no ledger row to replay, and a session the registry no
        // longer lists is never re-scanned afterwards.
        moved += host.aggregation.retargetSession(sid, RETIRED_WORKSPACE_ID)
        const record = state.ledgerRecords.get(sid)
        // Keep the in-memory record aligned with the aggregate; the persisted row
        // keeps its original workspace id and cwd, so recovery re-derives this.
        if (record !== undefined && (record.turns.length > 0 || record.usage.length > 0)) moved += 1
        if (record !== undefined) state.ledgerRecords.set(sid, retargetLedgerRecord(record))
      }
      if (moved > 0) state.retiredBucketUsed = true
    }
    installWorkspaceSnapshot(next)
    // Add path: scan only the sessions that belong to newly registered workspaces.
    if (addedWs.size === 0) return
    let records = null
    try {
      records = await ctx.sessionQuery.listSessions()
    } catch (err) {
      console.error('[all-usage] session list failed:', err)
      noteSyncError('session-list-failed')
    }
    if (!Array.isArray(records)) return
    state.sync.sessionsTotal = records.length
    markStatsChanged('scan')
    let snapshots = null
    try {
      snapshots = await loadSessionRevisions()
    } catch (err) {
      console.error('[all-usage] session persistence snapshots unavailable:', err)
    }
    for (const record of records) {
      if (state.disposed) return
      if (record === undefined || record === null || record.header === undefined) continue
      const sid = record.header.id
      const cwd = typeof record.header.cwd === 'string' ? record.header.cwd : ''
      const wsId = workspaceForCwd(cwd)
      if (sid === undefined || wsId === undefined) continue
      if (!addedWs.has(wsId)) continue
      state.knownSessionIds.add(sid)
      scanOneSession(sid, record, wsId, state.aggregationGeneration, snapshots)
    }
  }

  function sessionIdsFromRecords(records) {
    const ids = new Set()
    for (const record of records) {
      if (record === undefined || record === null || record.header === undefined) continue
      const sid = record.header.id
      const cwd = typeof record.header.cwd === 'string' ? record.header.cwd : ''
      const wsId = workspaceForCwd(cwd)
      if (sid !== undefined && wsId !== undefined) ids.add(sid)
    }
    return ids
  }
  async function reconcileSessions() {
    if (state.disposed || state.reconcileInFlight || !state.scan.done) return
    state.reconcilePending = false
    state.reconcileInFlight = true
    try {
      const records = await ctx.sessionQuery.listSessions()
      if (state.disposed || !Array.isArray(records)) return
      const currentIds = sessionIdsFromRecords(records)
      let removed = false
      for (const sid of state.knownSessionIds) {
        if (!currentIds.has(sid)) { removed = true; break }
      }
      if (removed && !state.disposed && state.scan.done) {
        console.info('[all-usage] session removal detected; rebuilding usage index')
        const generation = resetAggregationState()
        void runBaseline(generation)
        return
      }
      state.knownSessionIds.clear()
      for (const sid of currentIds) state.knownSessionIds.add(sid)
    } catch (err) {
      console.error('[all-usage] session reconciliation failed:', err)
      noteSyncError('session-reconcile-failed')
    } finally {
      state.reconcileInFlight = false
      if (state.reconcilePending && !state.disposed) scheduleReconcileHint()
    }
  }
  function scheduleReconcileHint() {
    if (state.disposed) return
    state.reconcilePending = true
    if (state.reconcileHintScheduled || state.reconcileInFlight) return
    state.reconcileHintScheduled = true
    const generation = state.aggregationGeneration
    void safeContextTimeout(RECONCILE_HINT_DELAY_MS).then((ready) => {
      if (generation !== state.aggregationGeneration) return
      state.reconcileHintScheduled = false
      if (ready && !state.disposed) void reconcileSessions()
    }, () => {
      if (generation === state.aggregationGeneration) state.reconcileHintScheduled = false
    })
  }
  function scheduleReconcileTimer() {
    if (state.disposed || state.reconcileTimer !== null) return
    state.reconcileTimer = setTimeout(() => {
      state.reconcileTimer = null
      if (!state.disposed) {
        void reconcileSessions()
        scheduleReconcileTimer()
      }
    }, RECONCILE_INTERVAL_MS)
    if (state.reconcileTimer && typeof state.reconcileTimer.unref === 'function') state.reconcileTimer.unref()
  }
  // Belt and braces for the registry probe: the event fast path can be missed
  // (dropped while scanning, or never delivered), and unlike the event this
  // cannot silently leave the workspace list stale until a restart.
  function scheduleWorkspaceProbeTimer() {
    if (state.disposed || state.workspaceProbeTimer !== null) return
    state.workspaceProbeTimer = setTimeout(() => {
      state.workspaceProbeTimer = null
      if (!state.disposed) {
        void runWorkspaceSync()
        scheduleWorkspaceProbeTimer()
      }
    }, WORKSPACE_PROBE_INTERVAL_MS)
    if (state.workspaceProbeTimer && typeof state.workspaceProbeTimer.unref === 'function') state.workspaceProbeTimer.unref()
  }

  // ---------- live feed ----------
  ctx.on('session/event', (session, event) => {
    if (state.disposed) return
    if (event === undefined || event === null) return
    const sid = session && session.id
    if (typeof sid !== 'string') return
    const billable = BILLED_TYPES.has(event.type)
    if (billable) {
      unfreezeLedgerRecord(sid)
      markLedgerDirty(sid)
    }
    const wsId = wsForLiveSession(session, sid)
    if (wsId === undefined) return
    const generation = state.aggregationGeneration
    if (billable) {
      state.knownSessionIds.add(sid)
      enqueue(sid, () => processLiveEvent(sid, wsId, event, generation))
      return
    }
    // A non-billed event cannot change usage or turns, but it must still move the
    // seq cursor: the old handler returned before the cursor reached it, so nearly
    // every later assistant/message looked like a seq gap and paid for a full
    // readSession + aggregation rebuild. It goes through the same per-session
    // chain as billed events, otherwise an async rebuild could observe a cursor
    // that has already skipped an unfolded billed event.
    enqueue(sid, () => advanceLiveCursor(sid, wsId, event, generation))
  })
  ctx.on('session/flush', async (session) => {
    if (state.disposed || session === null || typeof session !== 'object' || typeof session.id !== 'string') return
    const sid = session.id
    const previous = state.ledgerRecords.get(sid)
    const eventList = sessionEvents(session)
    // DSH sequences events with seq === log index: the tail event gives the
    // latest sequence in O(1) without scanning a 500K-event session twice.
    const tailEvent = eventList.length > 0 ? eventList[eventList.length - 1] : null
    const currentLastSeq = tailEvent !== null && Number.isSafeInteger(tailEvent.seq) && tailEvent.seq >= 0 ? tailEvent.seq : lastSeqOf(eventList)
    const hasNewEvents = state.ledgerDirtySessions.has(sid) || state.ledgerWriteFailedSessions.has(sid) || (previous === undefined && currentLastSeq >= 0) || (previous !== undefined && currentLastSeq > previous.lastSeq)
    if (!hasNewEvents) return
    // 只有确实带来新事件的 flush 才解冻；空 flush 不得把刚冻结的会话重新放回。
    unfreezeLedgerRecord(sid)
    const dirtyEpoch = state.ledgerDirtyEpochs.get(sid) || 0
    await Promise.all([state.ledgerReady, state.pricingReady])
    if (state.disposed) return
    const wsId = wsForLiveSession(session, sid)
    if (wsId === undefined) return
    // Any dirty flush whose log contains invalid sequences may have rewritten
    // history (even when a new tail was appended) or carries contract-external
    // events; refuse to fold it and rebuild the whole usage index instead, so
    // the in-memory aggregate and the persisted ledger cannot disagree.
    if (previous !== undefined && eventList.length > 0) {
      const sequence = sequenceProfile(eventList)
      if (sequence.hasInvalid) {
        if (state.scan.done && !state.disposed) {
          console.info('[all-usage] invalid sequences in flushed log; rebuilding usage index')
          // Persist the rebuild flag so the baseline cannot fast-path the stale
          // record (the persistence revision may still match a lagging log).
          const current = state.ledgerRecords.get(sid)
          if (current !== undefined) {
            current.rebuildRequired = 'invalid-flush-sequence'
            current.needsUpgrade = true
            void persistLedgerRecord(current)
          }
          const generation = resetAggregationState()
          void runBaseline(generation)
        }
        return
      }
    }
    const ledger = buildLedgerRecord(session, wsId, 'flush', undefined, previous)
    if (ledger === null) return
    // A rewrite that keeps the log monotonic (deleted/replaced payloads, same or
    // shorter tail) is invisible to the invalid-seq check above, and a session with
    // a live cursor is skipped by the baseline revision fast path. The old per-event
    // full resync used to clean that up by accident; it did removeSession + a full
    // refold on every assistant/message. Do it here instead, from the flush's own
    // in-memory event list: no readSession, and at most once per rewrite.
    // Guard is deliberately narrow — only an existing persisted record whose tail
    // did NOT grow (new lastSeq <= previous.lastSeq) can mean an in-place rewrite.
    // A normal flush (tail grew) or a session without a persisted record keeps the
    // cheap path, so this can never turn every flush into an O(n) rebuild.
    if (previous !== undefined && previous !== null && Number.isSafeInteger(previous.lastSeq) && previous.lastSeq >= 0
      && Number.isSafeInteger(ledger.lastSeq) && ledger.lastSeq <= previous.lastSeq) {
      host.aggregation.removeSession(sid)
      foldEvents(wsId, eventList, undefined, sid, 'live')
      state.sessionSeq.set(sid, lastSeqOf(eventList))
    }
    const canonical = storeLedgerRecord(ledger)
    if (canonical === ledger) void persistLedgerRecord(ledger)
    if (state.ledgerDirtyEpochs.get(sid) === dirtyEpoch) {
      state.ledgerDirtySessions.delete(sid)
      state.ledgerDirtyEpochs.delete(sid)
    }
  })
  ctx.on('session/disposed', () => {
    if (!state.disposed) scheduleReconcileHint()
  })
  // Workspace registry probe: DSH emits domain/changed after every durable
  // workspace-domain write (create/delete/rename/reorder/archive/attach/detach).
  // On any such change we re-read workspaceRegistry.list() and, when membership
  // changed, rescan only the affected workspaces — unchanged ones keep their
  // computed aggregates and ledger untouched.
  ctx.on('domain/changed', (change) => {
    if (state.disposed) return
    if (change === undefined || change === null) return
    if (change.domain !== 'workspace') return
    if (change.table !== 'workspaces' && change.table !== '') return
    state.sync.workspaceProbeEvents += 1
    scheduleWorkspaceSync()
  })

  return {
    foldEvent,
    foldEvents,
    lastSeqOf,
    sequenceProfile,
    enqueue,
    wsForLiveSession,
    cancelLiveResync,
    scheduleLiveResync,
    foldLiveFallback,
    syncLiveSession,
    resyncLiveSession,
    processLiveEvent,
    scheduleNativeBaselineRetry,
    scheduleBaselineRetry,
    runBaseline,
    synchronizeWorkspaceRegistry,
    scheduleWorkspaceSync,
    sessionIdsFromRecords,
    reconcileSessions,
    scheduleReconcileHint,
    scheduleReconcileTimer,
    scheduleWorkspaceProbeTimer,
    scheduleFreezeTimer,
    maybeFreeze,
    freezeOldSessions,
    unfreezeLedgerRecord,
    markLedgerDirty
  }
}
