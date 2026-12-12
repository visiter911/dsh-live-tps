// 0.2.7 回归：有界 top-N 分页必须与「全量 sort + slice」逐条等价。
// 运行：node tools/verify-records-paging.mjs
import { createAggregation } from '../vendor/dsh-all-usage/lib/aggregation.js'

const state = {
  usageByStep: new Map(),
  usageByLocalDate: new Map(),
  usageByUtcDate: new Map(),
  dataRevision: 1,
  pricingRevision: 1,
  statsRevision: 1,
  metadataRevision: 1,
  instanceId: 'verify',
  queryCache: new Map(),
}
const host = {
  state,
  markStatsChanged() {},
  commitPendingStats() {},
  resetSyncState() {},
  pricingSnapshot() { return null },
  syncSnapshot() { return null },
}
const agg = createAggregation(host)

const DAYS = ['2026-12-01', '2026-12-02', '2026-12-03']
let seq = 0
const total = 900
for (let i = 0; i < total; i += 1) {
  const date = DAYS[i % DAYS.length]
  const key = 'k' + i
  const item = {
    key,
    date,
    dateUtc: date,
    time: 1796000000000 + ((i * 7919) % 500000),
    seq: (seq += 1),
    sid: 's' + (i % 37),
    wsId: null,
    modelId: 'deepseek-flash',
    identity: { provider: 'deepseek', requestedModel: null, actualModel: 'deepseek-flash', legacy: false },
    values: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    cost: { status: 'priced', total: 0.001 },
  }
  state.usageByStep.set(key, item)
  if (!state.usageByLocalDate.has(date)) state.usageByLocalDate.set(date, new Set())
  state.usageByLocalDate.get(date).add(key)
  if (!state.usageByUtcDate.has(date)) state.usageByUtcDate.set(date, new Set())
  state.usageByUtcDate.get(date).add(key)
}

const scope = { start: '2026-12-01', end: '2026-12-03', utc: false }
const all = [...state.usageByStep.values()].map((item) => ({ item, date: item.date }))
all.sort((left, right) => agg.recordOrder(left.item, right.item))
const expected = all.map(({ item }) => agg.opaqueRecordId(item))

let checks = 0
let failures = 0
function fail(message) { failures += 1; console.log('FAIL', message) }

for (const offset of [0, 1, 100, 500, 899]) {
  for (const limit of [1, 12, 50, 200]) {
    const page = agg.queryRecords(scope, undefined, limit)
    checks += 1
    const bounded = []
    for (const item of state.usageByStep.values()) bounded.push(item)
    // 与全量排序后的前 offset+limit 比较（offset>0 时需先翻到该位置）
    let cursor
    let seen = []
    let step = 0
    while (seen.length <= offset + limit && step < 40) {
      const res = agg.queryRecords(scope, cursor, Math.min(200, offset + limit || 1))
      seen = seen.concat(res.items.map((row) => row.id))
      if (!res.hasMore) break
      cursor = res.nextCursor
      step += 1
    }
    const slice = seen.slice(offset, offset + limit)
    const want = expected.slice(offset, offset + limit)
    if (slice.join(',') !== want.join(',')) fail(`offset=${offset} limit=${limit} page mismatch`)
    if (page.total !== total) fail(`total=${page.total} expected ${total}`)
  }
}

// 整链翻页：拼起来必须等于全量
let cursor
const walked = []
let pages = 0
do {
  const res = agg.queryRecords(scope, cursor, 50)
  if (res.error) { fail('cursor error ' + res.error); break }
  walked.push(...res.items.map((row) => row.id))
  cursor = res.nextCursor
  pages += 1
  if (pages > 50) { fail('too many pages'); break }
} while (cursor)
checks += 1
if (walked.length !== total) fail(`walked ${walked.length} != ${total}`)
if (walked.join(',') !== expected.join(',')) fail('walked order differs from full sort')

console.log(JSON.stringify({ checks, failures, records: total, pages }))
process.exit(failures === 0 ? 0 : 1)
