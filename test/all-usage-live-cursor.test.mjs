// 回归：live 非计费事件必须推进 seq 水位线，否则每条 assistant/message 都会被判成
// gap 并触发一次整份 readSession + 聚合重建。
//   node test/all-usage-live-cursor.test.mjs
//
// 覆盖：
// 1. 连续非计费事件（tool/call 等）零 readSession，只推进水位线；
// 2. 新会话首事件仍读一次（无游标时只能整读）；
// 3. 丢一条 assistant/message：下一个事件检出 gap，正好 1 次 readSession 且该步用量被补回；
// 4. 非计费事件与计费事件同链：水位线不得越过尚未 fold 的计费事件（否则该步被静默丢弃）；
// 5. 非法 seq 的非计费事件不动水位线、不触发读；
// 6. seq 单调但载荷被改写的 flush：内存聚合被权威重建（删掉的用量消失），且不调用 readSession；
// 7. 尾正常增长的普通 flush 不触发 O(n) 重建；无既有记录的 flush 同样不重建。

import { createSessionSync } from '../vendor/dsh-all-usage/lib/session-sync.js'

const SID = 'probe-session'
const TIME0 = 1766400000000

let checks = 0
let failures = 0
function check(name, condition, detail) {
  checks += 1
  if (!condition) {
    failures += 1
    console.log('FAIL', name, detail === undefined ? '' : detail)
  }
}

function messageEvent(seq, step, turn = 1) {
  return {
    type: 'assistant/message',
    seq,
    time: TIME0 + seq,
    data: {
      turn,
      step,
      usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
      message: { id: 'm' + seq, source: { provider: 'probe', model: 'probe-model' } },
    },
  }
}
function otherEvent(seq, type) {
  return { type, seq, time: TIME0 + seq, data: {} }
}

function createHarness(options = {}) {
  const folded = new Map() // seq -> usage.folded
  const handlers = new Map()
  let log = []
  let currentSeq = -1
  let reads = 0
  let readEvents = 0
  let removals = 0
  const state = {
    disposed: false, aggregationGeneration: 0,
    sessionSeq: new Map(), liveResyncPending: new Set(), liveResyncTimers: new Map(), liveResyncAttempts: new Map(),
    sessionCount: new Set(), chains: new Map(),
    ledgerDirtySessions: new Set(), ledgerDirtyEpochs: new Map(), ledgerWriteFailedSessions: new Set(),
    ledgerRecords: new Map(), memberOf: new Map(), pathIndex: new Map(), wsMeta: new Map(),
    sessionModel: new Map(), sessionContextTimes: new Map(),
    ledgerReady: Promise.resolve(), pricingReady: Promise.resolve(),
    scan: { started: true, done: true, scanned: 0, total: 0, failed: 0 }, sync: {},
    knownSessionIds: new Set(), baselineRetryDelay: 1000, baselineRetryScheduled: false, baselineFallbackTimer: null,
    lastFreezeWeek: '', freezeTimer: null, reconcileTimer: null, reconcileHintScheduled: false,
    reconcilePending: false, reconcileInFlight: false, workspaceSyncTimer: null, workspaceSyncDeferred: false,
    workspaceProbeTimer: null, workspaceSyncInFlight: false, workspaceSyncPending: false,
  }
  const ctx = {
    on(name, fn) { handlers.set(name, fn) },
    timeout: async () => {},
    sessionQuery: {
      async readSession() {
        reads += 1
        const prefix = log.filter((item) => Number.isSafeInteger(item.seq) && item.seq <= currentSeq)
        readEvents += prefix.length
        return { session: {}, inheritedEventCount: 0, events: prefix }
      },
      async listSessions() { return [] },
    },
    workspaceRegistry: { list() { return [] } },
  }
  const host = {
    ctx, services: {}, state,
    aggregation: {
      validEventTime: () => true,
      identityFromRoute: (data, previous) => previous ?? null,
      identityFromMessage: (data, previous) => previous ?? null,
      coerceIdentity: (previous) => previous ?? null,
      addTurn: () => {},
      addUsage: (wsId, time, usage, identity, sid, data, seq) => { folded.set(seq, (folded.get(seq) || 0) + 1) },
      removeSession: () => { removals += 1; folded.clear() },
      resetAggregationState: () => 0,
    },
    ledger: {
      sessionEvents: (session) => (session && Array.isArray(session.events) ? session.events : []),
      // 默认 null（live 路径不需要账本）；flush 场景要求真实的非空记录才能走到补救分支。
      buildLedgerRecord: options.buildLedgerRecord === true
        ? (session, workspaceId) => {
            const events = session && Array.isArray(session.events) ? session.events : []
            let lastSeq = -1
            for (const item of events) if (Number.isSafeInteger(item.seq) && item.seq > lastSeq) lastSeq = item.seq
            return { sessionId: session && session.id, workspaceId, lastSeq, usage: [], turns: [] }
          }
        : () => null,
      applyLedgerRecord: () => {},
      storeLedgerRecord: (record) => record, replaceLedgerRecord: (record) => record,
      persistLedgerRecord: async () => {}, drainLedgerWrites: async () => {}, nextLedgerRevision: () => 1,
    },
    pricing: { backfillUnpricedCosts: () => ({ priced: 0 }), reconcileTemporalPricing: () => ({ reconciled: 0 }) },
    beginSync: () => {}, noteSyncError: () => {}, markStatsChanged: () => {}, commitPendingStats: () => {},
  }
  const sync = createSessionSync(host)
  state.memberOf.set(SID, 'probe-ws')
  if (options.previous !== undefined) state.ledgerRecords.set(SID, options.previous)
  if (options.dirty === true) { state.ledgerDirtySessions.add(SID); state.ledgerDirtyEpochs.set(SID, 1) }

  function send(event, options = {}) {
    if (options.drop === true) return undefined
    if (!Number.isSafeInteger(event.seq) || event.seq < 0) return handlers.get('session/event')({ id: SID, header: { cwd: 'probe' } }, event) && undefined
    currentSeq = event.seq
    handlers.get('session/event')({ id: SID, header: { cwd: 'probe' } }, event)
    return state.chains.get(SID)
  }
  return {
    state, sync, folded,
    get reads() { return reads },
    get readEvents() { return readEvents },
    get removals() { return removals },
    setLog(events) { log = events },
    seed(seq) { state.sessionSeq.set(SID, seq) },
    cursor() { return state.sessionSeq.get(SID) },
    send,
    flush(session) { return handlers.get('session/flush')(session) },
  }
}

const log = [
  otherEvent(0, 'turn/start'),
  messageEvent(1, 1),
  otherEvent(2, 'tool/call'),
  messageEvent(3, 2),
  otherEvent(4, 'step/end'),
  messageEvent(5, 3),
  otherEvent(6, 'turn/end'),
]

// ---- 1. 连续非计费事件：零 readSession，只推水位线 -------------------------------
{
  const h = createHarness()
  const events = []
  for (let seq = 0; seq <= 40; seq += 1) events.push(otherEvent(seq, 'tool/call'))
  h.setLog(events)
  h.seed(0)
  for (const event of events.slice(1)) await h.send(event)
  check('连续非计费事件不触发 readSession', h.reads === 0, 'reads=' + h.reads)
  check('连续非计费事件推进水位线到尾', h.cursor() === 40, 'cursor=' + h.cursor())
}

// ---- 2. 新会话首事件仍读一次 ---------------------------------------------------
{
  const h = createHarness()
  h.setLog([messageEvent(0, 1)])
  const chain = h.send(messageEvent(0, 1))
  await chain
  check('无游标的首个计费事件读一次', h.reads === 1, 'reads=' + h.reads)
  check('首事件用量被 fold', (h.folded.get(0) || 0) > 0, JSON.stringify([...h.folded.keys()]))
  check('首事件后游标落在该事件 seq', h.cursor() === 0, 'cursor=' + h.cursor())
}
{
  // 首个事件是非计费类型：不读，也不动水位线；随后的首个计费事件仍只读一次
  const h = createHarness()
  h.setLog([otherEvent(0, 'turn/start'), messageEvent(1, 1)])
  await h.send(otherEvent(0, 'turn/start'))
  check('无游标时的非计费事件不读', h.reads === 0, 'reads=' + h.reads)
  check('无游标时的非计费事件不动水位线', h.cursor() === undefined)
  await h.send(messageEvent(1, 1))
  check('随后首个计费事件读一次', h.reads === 1, 'reads=' + h.reads)
  check('随后首个计费事件用量被 fold', (h.folded.get(1) || 0) > 0, JSON.stringify([...h.folded.keys()]))
}

// ---- 3. 丢一条 assistant/message：正好 1 次读且用量补回 --------------------------
{
  const h = createHarness()
  h.setLog(log)
  h.seed(0)
  for (const event of log.slice(1)) {
    if (event.seq === 3) continue // 模拟总线丢投递；日志里仍然有它
    await h.send(event)
  }
  check('丢一条计费事件正好补读一次', h.reads === 1, 'reads=' + h.reads)
  check('补读快照包含丢失的事件', h.readEvents >= 5, 'readEvents=' + h.readEvents)
  check('丢失的用量以 seq=3 被 fold 回来', (h.folded.get(3) || 0) > 0, JSON.stringify([...h.folded.keys()]))
  check('seq=3 的用量只 fold 一次（无重复计费）', h.folded.get(3) === 1, 'count=' + h.folded.get(3))
  check('seq=1 的用量没有被重建重复计入', h.folded.get(1) === 1, 'count=' + h.folded.get(1))
  check('水位线对齐到日志尾', h.cursor() === 6, 'cursor=' + h.cursor())
}

// ---- 4. 水位线不得越过尚未 fold 的计费事件（同一条 chains 链） -------------------
{
  const h = createHarness()
  h.setLog([messageEvent(1, 1), otherEvent(2, 'tool/call')])
  h.seed(0)
  const first = h.send(messageEvent(1, 1))   // 计费事件：异步 fold
  const second = h.send(otherEvent(2, 'tool/call')) // 紧接着的非计费事件：只推水位线
  await second
  check('并发投递时计费事件先被 fold', (h.folded.get(1) || 0) > 0, JSON.stringify([...h.folded.keys()]))
  check('水位线随后才推进到 2', h.cursor() === 2, 'cursor=' + h.cursor())
  check('该场景不触发 readSession', h.reads === 0, 'reads=' + h.reads)
}

// ---- 5. 非法 seq 的非计费事件不动水位线、不触发读 --------------------------------
{
  const h = createHarness()
  h.setLog([otherEvent(5, 'tool/call')])
  h.seed(3)
  const broken = { type: 'tool/call', time: TIME0 + 6, data: {} } // 没有 seq
  await h.send(broken)
  check('非法 seq 不触发 readSession', h.reads === 0, 'reads=' + h.reads)
  check('非法 seq 不动水位线', h.cursor() === 3, 'cursor=' + h.cursor())
}

// ---- 6. flush：seq 单调但载荷被改写 → 内存聚合权威重建，且零 readSession ----------
{
  const previous = { sessionId: SID, workspaceId: 'probe-ws', lastSeq: 6, lastRevision: 'rev1', usage: [], turns: [], updatedAt: 1 }
  const h = createHarness({ buildLedgerRecord: true, previous, dirty: true })
  // 模拟 live 已经 fold 过的旧聚合，其中 seq=3 会在重写里被删掉
  h.folded.set(1, 1); h.folded.set(3, 1); h.folded.set(5, 1)
  const rewritten = log.slice()
  rewritten[3] = otherEvent(3, 'tool/call') // 同一 seq，usage 载荷被换成非计费事件
  await h.flush({ id: SID, events: rewritten })
  check('重写后删掉的用量从聚合里消失', !h.folded.has(3), JSON.stringify([...h.folded.keys()]))
  check('保留下来的用量被重新 fold', h.folded.get(1) === 1 && h.folded.get(5) === 1, JSON.stringify([...h.folded.keys()]))
  check('重写 flush 不调用 readSession', h.reads === 0, 'reads=' + h.reads)
  check('重写 flush 只重建一次', h.removals === 1, 'removals=' + h.removals)
  check('水位线对齐到事件列表最大 seq', h.cursor() === 6, 'cursor=' + h.cursor())
}

// ---- 7. 尾正常增长的普通 flush：不触发 O(n) 重建 --------------------------------
{
  const previous = { sessionId: SID, workspaceId: 'probe-ws', lastSeq: 5, lastRevision: 'rev1', usage: [], turns: [], updatedAt: 1 }
  const h = createHarness({ buildLedgerRecord: true, previous, dirty: true })
  h.folded.set(1, 1); h.folded.set(3, 1); h.folded.set(5, 1)
  await h.flush({ id: SID, events: log }) // 尾 6 > previous.lastSeq 5
  check('尾增长 flush 不重建聚合', h.removals === 0, 'removals=' + h.removals)
  check('尾增长 flush 保留既有聚合', h.folded.get(3) === 1 && h.folded.get(1) === 1, JSON.stringify([...h.folded.keys()]))
  check('尾增长 flush 不调用 readSession', h.reads === 0, 'reads=' + h.reads)
}

// ---- 8. 没有既有记录的 flush：不做补救重建（guard 要求 previous.lastSeq >= 0） -----
{
  const h = createHarness({ buildLedgerRecord: true, dirty: true })
  h.folded.set(1, 1); h.folded.set(3, 1)
  await h.flush({ id: SID, events: log })
  check('无既有记录时 flush 不重建', h.removals === 0, 'removals=' + h.removals)
  check('无既有记录时既有聚合保留', h.folded.get(3) === 1, JSON.stringify([...h.folded.keys()]))
}

console.log(JSON.stringify({ checks, failures }))
process.exit(failures === 0 ? 0 : 1)
