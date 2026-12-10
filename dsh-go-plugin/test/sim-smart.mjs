import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createManager } from '../lib/core.js'
import { readEvidence, searchEvidence } from '../../portable/lib/evidence.js'
import { attachDshGoMock } from '../../portable/test/host-mocks.mjs'

const rounds = Number(process.argv[2] || process.env.N || 10_000)
assert.ok(Number.isSafeInteger(rounds) && rounds >= 5 && rounds <= 100_000, 'Expected 5 to 100,000 rounds')
const base = mkdtempSync(join(tmpdir(), 'context-archive-stress-'))
const previousRoot = process.env.CA_HOME
process.env.CA_HOME = base
const startMemory = process.memoryUsage()
let maxRss = startMemory.rss
let maxHeap = startMemory.heapUsed
const measurements = []

function sizes(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sizes(path)
    return [{ file: relative(base, path), bytes: statSync(path).size }]
  })
}

function sample(round) {
  const memory = process.memoryUsage()
  maxRss = Math.max(maxRss, memory.rss)
  maxHeap = Math.max(maxHeap, memory.heapUsed)
  const files = sizes(base)
  measurements.push({
    round,
    archiveBytes: files.reduce((total, entry) => total + entry.bytes, 0),
    rssBytes: memory.rss,
    heapUsedBytes: memory.heapUsed,
  })
  return files
}

try {
  const id = 'benchmark-dsh-go'
  const host = attachDshGoMock()
  const actionResult = host.setArchive(id, true)
  assert.match(actionResult.toast, /开启/)
  const manager = createManager({ root: base })
  assert.equal(manager.stateById(id).enabled, true)
  const standingRule = '本会话的正式答复至少 300 字。'
  manager.setRuleById(id, 'answer-minimum', standingRule)
  sample(0)
  const checkpointRounds = new Set([1, 4, 5, 100, 1_000, 2_500, 5_000, 7_500, rounds])
  const startTime = performance.now()
  let seq = 0
  let maxDigestChars = 0
  let beforeProfile = null
  let firstProfile = null
  function emit(type, data) {
    const event = { type, data, seq: ++seq, time: Date.now() }
    host.event(id, event)
  }
  const workload = [
    '必须保留当前任务的安全路径和可验证验收标准。',
    '请核对会话归档、摘要来源和最新决定。',
    '目标是可复现地处理每一轮上下文压缩。',
    '本轮检查压缩前后的操作记录和必要约束。',
  ]
  function benchmarkText(round) {
    return '上下文压缩归档验收，核对长期规则、工具证据、概要和原文。第 ' + round + ' 轮。' +
      workload[round % workload.length]
  }
  for (let round = 1; round <= rounds; round++) {
    emit('user/message', { role: 'user', content: [{ type: 'text', text:
      benchmarkText(round) }] })
    emit('tool/call', { name: 'compress', callId: 'round-' + round, arguments: '{}' })
    emit('tool/result', { message: { role: 'tool', toolCallId: 'round-' + round, isError: false, content: [] } })

    if (checkpointRounds.has(round)) {
      const state = manager.stateById(id)
      assert.equal(state.topicWritePending, null, 'Single-topic workload does not require topic write consent')
      assert.equal(state.compressions, round, 'Confirmed compression count at round ' + round)
      assert.equal(state.profileReady, round >= 5, 'Profile appears at fifth confirmed compression')
      if (round === 4) beforeProfile = state.profileReady
      if (round === 5) firstProfile = state.profileReady
      maxDigestChars = Math.max(maxDigestChars, host.digest(id).length)
      sample(round)
    }
    if (round % 100 === 0) {
      const memory = process.memoryUsage()
      maxRss = Math.max(maxRss, memory.rss)
      maxHeap = Math.max(maxHeap, memory.heapUsed)
    }
  }
  const elapsedMs = Math.round(performance.now() - startTime)
  const files = sizes(base)
  const status = manager.stateById(id)
  const folder = status.folder
  const restart = createManager({ root: base })
  assert.equal(restart.stateById(id).compressions, rounds)
  const digest = restart.textFor({ session: { id } }, { allowInitial: true })
  assert.ok(digest.length > 0, 'Summary persisted after reopening')
  const ruleBlock = restart.ruleContextFor(id)
  assert.ok(ruleBlock.includes(standingRule))
  assert.ok(digest.startsWith(ruleBlock), 'The live rule leads the restored summary')
  assert.ok(readFileSync(join(folder, 'memory.md'), 'utf8').startsWith(ruleBlock))
  const source = restart.evidenceSource(id)
  const lookupStart = performance.now()
  const first = await searchEvidence(source, { query: '第 1 轮。', role: 'user', mode: 'exact', limit: 1 })
  const firstOriginal = await readEvidence(source, { seq: first.hits[0]?.seq })
  const latest = await searchEvidence(source, { query: '第 ' + rounds + ' 轮。', role: 'user', mode: 'exact', limit: 1 })
  const latestOriginal = await readEvidence(source, { seq: latest.hits[0]?.seq })
  const firstAndLatestLookupMs = Math.round(performance.now() - lookupStart)
  assert.equal(firstOriginal.record.evidence, 'original')
  assert.equal(latestOriginal.record.evidence, 'original')
  assert.equal(firstOriginal.record.text, benchmarkText(1))
  assert.equal(latestOriginal.record.text, benchmarkText(rounds))
  const activeJournal = readFileSync(join(folder, 'journal.md'), 'utf8')
  assert.ok(activeJournal.includes('第 ' + rounds + ' 轮'), 'Last user event is in the archive')
  assert.ok(host.panelState(id).countText.includes(String(rounds)), 'Panel reports the confirmed count')
  assert.ok(maxDigestChars <= 3_900)
  const endMemory = process.memoryUsage()
  maxRss = Math.max(maxRss, endMemory.rss)
  maxHeap = Math.max(maxHeap, endMemory.heapUsed)
  console.log(JSON.stringify({
    ok: true,
    node: process.version,
    os: process.platform + '-' + process.arch,
    rounds: status.compressions,
    hostEvents: seq,
    profileVersion: status.profileVersion,
    firstProfileAt: !beforeProfile && firstProfile ? 5 : null,
    reopenedCompressions: restart.stateById(id).compressions,
    visibleDshGoPanelCount: host.panelState(id).countText,
    archivedLastMessage: true,
    earliestRecordRecoveredAfterReopen: firstOriginal.record.seq,
    latestRecordRecoveredAfterReopen: latestOriginal.record.seq,
    priorityRuleSurvived: true,
    firstAndLatestLookupMs,
    elapsedMs,
    eventsPerSecond: Math.round(seq / (elapsedMs / 1_000)),
    archiveBytes: files.reduce((total, entry) => total + entry.bytes, 0),
    sessionFolderBytes: sizes(folder).reduce((total, entry) => total + entry.bytes, 0),
    files,
    maxSampledDigestChars: maxDigestChars,
    startRssBytes: startMemory.rss,
    endRssBytes: endMemory.rss,
    sampledPeakRssBytes: maxRss,
    osPeakRssBytes: process.resourceUsage().maxRSS * 1024,
    startHeapUsedBytes: startMemory.heapUsed,
    endHeapUsedBytes: endMemory.heapUsed,
    sampledPeakHeapUsedBytes: maxHeap,
    measurements,
  }, null, 2))
} finally {
  if (previousRoot === undefined) delete process.env.CA_HOME
  else process.env.CA_HOME = previousRoot
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
