# Changelog

## 0.3.2

The live path no longer re-reads the whole session for every event.

- Root cause: the `session/event` handler admitted only five event types, so the seq
  watermark (`state.sessionSeq`) never advanced for the other ~88% of events. Every
  admitted event then looked like a gap (`seq > last + 1`), and each one ran
  `syncLiveSession`: a full `sessionQuery.readSession` plus `removeSession` and a
  complete re-fold.
- Measured on three real logs: one full read per billable event (1,528 reads on a
  13.4K-event session, 11.38 reads per 100 events, 24.3 s of folding); after the
  change 0 reads per 100 events and 1 read on cold start, with 24.3 s → 72 ms.
- `BILLED_TYPES` is now shared by the fold filter and the handler so the two can never
  drift. Non-billed events advance the watermark through `advanceLiveCursor()` on the
  same per-session chain, without touching the ledger, session count, or usage.
- A true gap (dropped delivery, invalid seq) still routes into the existing recovery
  path: the drop probe shows exactly one read and the missing usage restored.
- `session/flush` now rebuilds the in-memory aggregate from its own event list when an
  existing record's tail did not grow (an in-place rewrite); no `readSession` is added
  and a normal flush keeps the cheap path.
- Billing parity re-checked against the old logic on all three logs: daily totals,
  usage records and turn records are identical.
- Added `test/all-usage-live-cursor.test.mjs` (30 assertions).

## 0.3.1

The reported-rate ceiling is raised to 1500 tok/s.

- `MAX_REPORTED_TPS` 700 → 1500. The ceiling only exists to catch burst flushes (dozens of
  chunks arriving within tens of milliseconds); with 0.3.0's per-model calibration the
  factor sits around 1.4–1.7, so a fast session could reach the old 700 and be flattened
  to it. 1500 is still far above real throughput for current models, so anything that
  reaches it is genuinely an anomaly.
- Window parameters are unchanged (`WINDOW_MS` 5000, `MIN_DIVISOR_MS` 2000,
  `STALL_MS` 2500, `HOLD_MS` 1500).
- New assertions pin the boundary: 20000 tokens over 5 s clamps to exactly 1500, 1499 and
  1499.9 pass through untouched, and 1500.5 clamps.

## 0.3.0

Live tok/s is calibrated per model from provider usage instead of trusting the character
heuristic alone.

- Measured on 199 real steps of one session: the heuristic saw 0.511 of the tokens the
  provider billed, because a large share of generated tokens (reasoning) never appears in
  the visible text. The meter was therefore reading about half the true rate.
- Added `TpsCalibration`: one row per `provider|model`, accumulating `sumRaw`/`sumActual`
  with decay 0.9 (≈10-step memory) and reporting `clamp(sumActual / sumRaw, 0.25, 4)`.
  A single step's observation is clamped before it contributes, so one 1-character /
  1000-token outlier cannot drag the whole model factor.
- Streaming chunks now write `raw × factor` into the rate samples; the raw estimate is
  still what feeds the per-step ratio. An unknown model reports factor 1, so the first
  step of a session behaves exactly as before.
- The step-end usage correction now compares against the effective sum, not the raw one.
- `/live-tps/v1/stats` gains a read-only `calibration` block (at most 8 rows) for diagnosis.
- Replay after the change: all 199 steps 0.511 → 0.963, last 20 steps 0.656 → 1.045,
  eco-only 187 steps 0.512 → 0.956, all inside 1.0 ± 0.1.
- `MAX_REPORTED_TPS` stays at 700 in this release (raised to 1500 in 0.3.1).

## 0.2.9

The embedded usage engine is mounted by route probing alone.

- `mountUsageEngine()` no longer reads `ctx.loader.entries()`. That API is not part of the
  0.3.x surface, and it reported disabled rows as present, so a stopped external
  `dsh-all-usage` could keep the embedded engine from mounting at all.
- The plugin now waits for the real `/api/all-usage` route (40 × 50 ms) and mounts only if it
  never appears. The window matches the old two-stage budget, so startup timing is unchanged.
- A failed mount is logged instead of thrown, so a conflict with an external engine can no
  longer take down the plugin.

## 0.2.8

Accepts DSH 0.3.x.

- `engines.dsh` widened from `>=0.2.0-rc.1 <0.3.0-0` to `>=0.2.0-rc.1 <0.4.0-0`.
  DSH enforces this range both at install and at profile startup, so the old upper
  bound refused 0.3.0-rc.1 outright and demanded a per-version waiver.
- Verified against the published 0.3.0-rc.1 client contract: `window.__ModuleLoader__.load`
  and the `sidebar.footer.action` list slot are unchanged, and `session/event` plus
  `agent/assistant-stream` are still the documented host channels.
- Client plugins run on React 19 in 0.3; this client uses `React.createElement`, hooks and
  an optional `react-dom` portal, all of which remain available.

## 0.2.7

`/records` no longer materializes every record before returning one page.

- `queryRecords()` is now a single bounded pass: it keeps only `offset + limit` rows,
  placed by binary search, and counts an exact `total`. Memory is O(offset + limit)
  instead of the whole range — 175,951 rows / 235 MB / 19.9 s per request for "all".
- `recordsQueryCache` and both of its invalidation sites are gone: a running session used
  to bump `dataRevision` on every flush, so the full sorted array was rebuilt and thrown
  away continuously (worst case 20 scopes × 235 MB).
- The response now carries `total`; the dashboard shows "shown N of M" and a **Load more**
  button (+50 per press) instead of a hard-coded 10-row slice, and says "all loaded" at the end.
- Added `test/records-paging.test.mjs`: compares the paged result against the old
  sort + slice for offsets 0/1/100/500/899 × limits 1/12/50/200, and walks the cursor chain
  to assert the concatenation equals the full ordering.

> **Source note.** 0.2.5 and 0.2.6 are not in this tree. The local checkout
> (`plugins-src/dsh-live-tps`, last reached 0.2.7) was zero-filled by a disk fault; the
> surviving session logs only hold fragment edits for those versions, not whole files.
> This tree is 0.2.4 plus the documented 0.2.7 change above, verified by the harness.

## 0.2.4

The trend chart now plots total processed tokens instead of output tokens.

- Added `bucketTotal()` = input + cacheRead + output, matching the "share by total" metric.
- The dashboard trend (rolling 24 h for today, daily otherwise) and the popover's daily bars
  both use it, so a day full of cache reads no longer looks tiny next to a day of fresh output.
- Chart tooltip now labels the value with "total processed"; the chart title changed from
  "Output trend" to "Total processed trend" (en/zh).
- Cost and call tooltips are unchanged.

## 0.2.3

The footer peak now records the sum of all sessions, not the fastest single session.

- `globalPeakTps` is updated in `snapshot()` from the summed live rate. It used to be raised
  inside `recordPeak()` from each session's own peak, so it could never exceed the fastest
  single session — with several sessions streaming at once the "max" read far too low.
- Per-session peak and per-model peak keep their original meaning (the session's own peak).
- Exposed the aggregate rule in `global.peakTps`; a unit case now asserts
  `global.peakTps > fastestSessionPeak × 1.5` when two sessions stream at the same rate.

## 0.2.2

Fix the opposite problem introduced in 0.2.1: the readout could sit at 0 while tokens were
still arriving.

- Compute the rate over a divisor clamped to `[2 s, 5 s]` instead of `now - firstSample`.
  Using the real span made a buffered flush (dozens of chunks arriving within tens of
  milliseconds) read as several thousand tok/s; using a span threshold then made the very next
  sample read as 0. The clamped divisor is stable in both directions.
- Remove the sample-count/span warmup gate that caused the 0; a single burst now reports a
  plausible rate instead of nothing.
- `STALL_MS` 2000 → 2500 and a `HOLD_MS` (1.5 s) carry-over so the value does not flash 0
  between two samples of the same stream.
- Expose `minDivisorMs`, `stallMs`, `holdMs`, and a `diag` block (frames / deltas / tokens) on
  `/live-tps/v1/stats` so this class of bug is observable instead of guessed at.

## 0.2.1

Live speed now stops the instant generation ends, instead of coasting for the rest of the
5-second window.

- Stop the meter immediately on `assistant/message`, `tool/call`, `llm/retry`, `step/end`,
  `turn/end`, and on the `end` frame of `agent/assistant-stream`. Previously only the sliding
  window expired, so the readout kept showing the last speed for up to 5 seconds and looked
  like a stall.
- Report 0 while a session has produced tokens for less than `MIN_SPAN_MS` (1 s), and after
  `STALL_MS` (2 s) without a new token — a buffered burst can no longer be divided by a
  few-millisecond span and shown as several thousand tok/s.
- A resumed stream no longer inherits the previous segment's samples, which was the source of
  a spurious spike on resume.
- Chunk timestamps that are missing fall back to the arrival time instead of being stored as
  `undefined`, which previously kept samples in the window forever.

## 0.2.0

First public release.

- Single sidebar footer entry: live tok/s, peak speed, today's tokens and cost.
- Popover with active sessions and today's usage summary.
- Full usage dashboard: cost, cache hit rate, token metrics, rolling 24-hour output trend,
  per-model / per-provider breakdown, workspace breakdown, recent calls.
- Embedded usage engine (`vendor/dsh-all-usage`, MIT) so no separate `dsh-all-usage`
  install is required; it steps aside automatically when the external plugin is enabled.
- DeepSeek Search / Fetch API billing in CNY per successful request, starting 2026-11-01.
- Ledger sharded over 256 files with a 5-second write debounce to keep the host responsive
  on large session histories.
- `THIRD-PARTY-NOTICES.md` records the vendored engine's provenance: upstream tag `v1.1.18`,
  commit `3f05af7`, source archive SHA-256, per-file blob hashes and the three local changes.

## 0.1.0

Internal development version. Not published.
