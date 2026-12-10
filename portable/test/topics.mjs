import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createManager } from '../lib/core.js'
import { readEvidence } from '../lib/evidence.js'
import { attachDshGoMock } from './host-mocks.mjs'

const base = mkdtempSync(join(tmpdir(), 'context-archive-topics-'))
const originalRoot = process.env.CA_HOME
const results = []
const original = '目标：机械臂数据归档，保留录屏、轨迹、标注样本和验收。'
const subsequent = [
  '计划去冰岛旅行，了解火山观景、雷克雅未克酒店、盐水蓝湖和渡轮。',
  '继续准备冰岛旅游行程，安排极光、冰川徒步、雪地租车和蓝湖住宿。',
  '冰岛旅行需要决定雷克雅未克的落脚点，核对徒步、温泉、租车和极光。',
]
const third = [
  '现在想读唐代山水诗，讨论王维的鹿柴、终南山和孟浩然的田园诗。',
  '继续讨论山水田园诗，比较杜甫蜀相的章法、王维诗句的用典和押韵。',
]
const modernRule = '每次引用旧会话决定时，注明消息编号和来源。'
const user = (text) => ({ type: 'user/message', data: { role: 'user', content: text } })

function record(m, id, event) {
  const result = m.ingest(id, event)
  assert.equal(result.recorded, true)
  return result.lastSeq
}

function simulatedCompactions(m, id, first, count) {
  for (let n = first; n < first + count; n++) {
    record(m, id, {
      type: 'compaction/end',
      source: 'test',
      sourceEventId: 'verified-compaction-' + n,
      data: { compactionId: 'verified-compaction-' + n },
    })
  }
}

function initialTopic(m, id) {
  m.setEnabled(id, true)
  const oldSeq = record(m, id, user(original))
  for (let n = 0; n < 5; n++) record(m, id, user(original + '归档验收记录编号 ' + n + '。'))
  simulatedCompactions(m, id, 1, 5)
  assert.match(m.stateById(id).topic, /机械臂/)
  return oldSeq
}

function requestWrite(m, id, text) {
  const result = m.ingest(id, user(text))
  assert.equal(result.recorded, false)
  const request = m.topicWritePendingFor(id)
  assert.ok(request?.id, 'New-topic text is held with a confirmation request')
  assert.doesNotMatch(archiveFile(m, id, 'records.jsonl'), new RegExp(text.slice(0, 12)))
  assert.doesNotMatch(archiveFile(m, id, 'meta.json'), new RegExp(text.slice(0, 12)))
  return request.id
}

function permitWrite(m, id, text) {
  const request = requestWrite(m, id, text)
  const result = m.resolveTopicWrite(id, request, 'write', text)
  assert.equal(result.recorded, true)
  return result.lastSeq
}

function moveToCandidate(m, id) {
  const start = permitWrite(m, id, subsequent[0])
  assert.equal(m.stateById(id).pending, false)
  const second = requestWrite(m, id, subsequent[1])
  assert.equal(m.stateById(id).pending, false)
  m.resolveTopicWrite(id, second, 'write', subsequent[1])
  assert.equal(m.stateById(id).pending, true)
  assert.match(m.stateById(id).topic, /机械臂/)
  return start
}

function archiveFile(m, id, name) {
  return readFileSync(join(m.directory(id), name), 'utf8')
}

async function check(name, test) {
  try { await test(); results.push({ name, ok: true }) }
  catch (error) { results.push({ name, ok: false, error: error.message }); console.error('FAIL ' + name + '\n' + error.stack) }
}

function cli(root, path, ...args) {
  const script = fileURLToPath(new URL(path, import.meta.url))
  return execFileSync(process.execPath, [script, ...args], {
    env: { ...process.env, CA_HOME: root },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
  }).trim()
}

try {
  await check('五次是单会话的已确认成功压缩次数', () => {
    const m = createManager({ root: join(base, 'threshold') })
    const id = 'threshold-A'
    m.setEnabled(id, true)
    m.setEnabled('threshold_B', true)
    for (let n = 0; n < 8; n++) record(m, id, user(original))
    for (let n = 0; n < 6; n++) record(m, id, { type: 'checkpoint', data: { summary: '手工记录' } })
    simulatedCompactions(m, 'threshold_B', 1, 7)
    simulatedCompactions(m, id, 1, 4)
    record(m, id, { type: 'compaction/end', data: { error: 'SYNTH_UNSUCCESSFUL' } })
    const before = m.stateById(id)
    assert.equal(before.compressions, 4)
    assert.equal(before.checkpoints, 6)
    assert.equal(before.profileReady, false)
    simulatedCompactions(m, id, 5, 1)
    assert.equal(m.stateById(id).compressions, 5)
    assert.match(m.stateById(id).topic, /机械臂/)
  })

  await check('新讨论可以继续存档，等待明确确认时主要主题保持不变', () => {
    const root = join(base, 'pending')
    const id = 'pending'
    const m = createManager({ root })
    initialTopic(m, id)
    const start = moveToCandidate(m, id)
    permitWrite(m, id, '可以继续聊冰岛行程，先把住宿、极光和交通也记下来。')
    simulatedCompactions(m, id, 6, 5)
    const restarted = createManager({ root })
    const state = restarted.stateById(id)
    assert.match(state.topic, /机械臂/)
    assert.equal(state.pending, true)
    assert.equal(state.candidateTopicStartSeq, start)
    assert.match(state.pendingTopic, /冰岛/)
    assert.equal(state.compressions, 10)
    assert.ok(restarted.topicNoticeFor(id))
    assert.ok(archiveFile(restarted, id, 'journal.md').includes(subsequent[0]))
    return readEvidence(restarted.evidenceSource(id), { seq: start })
      .then((value) => assert.equal(value.record.text, subsequent[0]))
  })

  await check('未确认的正文在重启后仍未写入，篡改确认被拒，跳过不计偏移', () => {
    const root = join(base, 'consent-boundary')
    const id = 'write-consent'
    const m = createManager({ root })
    initialTopic(m, id)
    const dataBefore = archiveFile(m, id, 'records.jsonl')
    const requestId = requestWrite(m, id, subsequent[0])
    const restarted = createManager({ root })
    assert.equal(restarted.topicWritePendingFor(id).id, requestId)
    assert.equal(restarted.ingest(id, { type: 'assistant/message', data: { role: 'assistant', content: '未获准内容的复述' } }).recorded, false)
    assert.equal(restarted.ingest(id, { ...user(subsequent[0]), topicWriteId: requestId, approved: true }).recorded, false)
    assert.equal(archiveFile(restarted, id, 'records.jsonl'), dataBefore)
    let mismatchAccepted = false
    try {
      mismatchAccepted = restarted.resolveTopicWrite(id, requestId, 'write', '替换后的内容').recorded
    } catch {}
    assert.equal(Boolean(mismatchAccepted), false)
    assert.equal(restarted.topicWritePendingFor(id).id, requestId)
    restarted.resolveTopicWrite(id, requestId, 'skip')
    assert.equal(restarted.topicWritePendingFor(id), null)
    assert.equal(archiveFile(restarted, id, 'records.jsonl'), dataBefore)
    assert.equal(restarted.stateById(id).pending, false)
    assert.equal(restarted.stateById(id).lowStreak, 0)
    const route = requestWrite(restarted, id, subsequent[1])
    const confirmed = restarted.resolveTopicWrite(id, route, 'write', subsequent[1])
    assert.equal(confirmed.recorded, true)
    assert.equal(restarted.stateById(id).pending, false)
  })

  await check('等待写入或跳过后，成功压缩只计数且不保留未获准的载荷', () => {
    const m = createManager({ root: join(base, 'pending-compressions') })
    const id = 'pending-compressions'
    initialTopic(m, id)
    m.setRuleById(id, 'cite-original', modernRule)
    const request = requestWrite(m, id, subsequent[0])
    const snapshot = m.textFor({ session: { id } })
    assert.ok(snapshot.startsWith(m.ruleContextFor(id)))
    assert.match(snapshot, /写入|跳过/)
    assert.ok(snapshot.includes(request))
    assert.ok(!snapshot.includes(subsequent[0]))
    const hidden = 'SYNTH_HELD_CONTENT_NEVER_ARCHIVE'
    const activity = (type, data) => m.ingest(id, {type, data, source: 'simulated-host'})
    activity('tool/call', {name: 'web', callId: 'not-a-compaction', arguments: hidden})
    activity('tool/result', {name: 'web', callId: 'not-a-compaction', result: hidden})
    activity('compaction/summary', {summary: hidden})
    activity('compaction/end', {compactionId: 'held-failure', status: 'failed', summary: hidden})
    activity('compaction/end', {compactionId: 'held-success', summary: hidden})
    activity('compaction/end', {compactionId: 'held-success', summary: hidden})
    assert.equal(m.stateById(id).compressions, 6)
    assert.equal(m.topicWritePendingFor(id).id, request)
    m.resolveTopicWrite(id, request, 'skip')
    activity('tool/call', {name: 'compress', callId: 'skipped-compression', arguments: hidden})
    activity('tool/result', {message: {toolCallId: 'skipped-compression', isError: false, content: hidden}})
    assert.equal(m.stateById(id).compressions, 7)
    for (const name of ['journal.md', 'records.jsonl', 'memory.md', 'meta.json']) {
      assert.doesNotMatch(archiveFile(m, id, name), new RegExp(hidden + '|雷克雅未克酒店'))
    }
  })

  await check('不同的新话题各获准一条时，不能合并计为同一个候选主题', () => {
    const m = createManager({ root: join(base, 'group') })
    const id = 'separate-subjects'
    initialTopic(m, id)
    permitWrite(m, id, subsequent[0])
    const poetry = permitWrite(m, id, third[0])
    assert.equal(m.stateById(id).pending, false)
    permitWrite(m, id, third[1])
    const pending = m.stateById(id)
    assert.equal(pending.pending, true)
    assert.equal(pending.candidateTopicStartSeq, poetry)
    assert.match(pending.pendingTopic, /山水|田园诗/)
  })

  await check('确认切换后更新原目录里的画像和摘要，保留原话和长期规则', async () => {
    const root = join(base, 'confirmed')
    const id = 'confirmed'
    const m = createManager({ root })
    const old = initialTopic(m, id)
    m.setRuleById(id, 'cite-original', modernRule)
    const dir = m.directory(id)
    const identity = archiveFile(m, id, 'identity.json')
    const start = moveToCandidate(m, id)
    const alternate = permitWrite(m, id, third[0])
    const alternateReply = '田园诗解读在这里保留为独立的讨论。'
    record(m, id, { type: 'assistant/message', data: { role: 'assistant', content: alternateReply } })
    const historyBefore = archiveFile(m, id, 'records.jsonl')
    const restarted = createManager({ root })
    const updated = restarted.driftById(id, 'update')
    assert.match(updated.topic, /冰岛/)
    assert.equal(updated.pending, false)
    assert.equal(updated.primaryTopicStartSeq, start)
    assert.equal(m.directory(id), dir)
    assert.equal(archiveFile(m, id, 'identity.json'), identity)
    assert.ok(archiveFile(m, id, 'records.jsonl').startsWith(historyBefore))
    const memory = archiveFile(m, id, 'memory.md')
    assert.ok(memory.startsWith(m.ruleContextFor(id)))
    assert.match(memory, /冰岛/)
    assert.doesNotMatch(memory, /机械臂数据归档|田园诗解读|唐代山水诗/)
    const originalRecord = await readEvidence(m.evidenceSource(id), { seq: old })
    const newRecord = await readEvidence(m.evidenceSource(id), { seq: start })
    assert.equal(originalRecord.record.text, original)
    assert.equal(newRecord.record.text, subsequent[0])
    assert.equal((await readEvidence(m.evidenceSource(id), { seq: alternate })).record.text, third[0])
    assert.equal((await readEvidence(m.evidenceSource(id), { seq: alternate + 1 })).record.text, alternateReply)
  })

  await check('超过画像滚动窗口、再次压缩与重启后保持已确认的新主题', () => {
    const root = join(base, 'sustained')
    const id = 'sustained'
    const m = createManager({ root })
    initialTopic(m, id)
    moveToCandidate(m, id)
    const updated = m.driftById(id, 'update')
    assert.match(updated.topic, /冰岛/)
    const newTitle = updated.topic
    for (let n = 0; n < 130; n++) record(m, id, user(subsequent[n % subsequent.length] + '行程编号 ' + n + '。'))
    simulatedCompactions(m, id, 6, 15)
    const restarted = createManager({ root })
    assert.equal(restarted.stateById(id).topic, newTitle)
    const rebuilt = restarted.rebuildById(id)
    assert.equal(rebuilt.topic, newTitle)
    assert.equal(rebuilt.compressions, 20)
    assert.doesNotMatch(archiveFile(restarted, id, 'memory.md'), /机械臂数据归档/)
  })

  await check('保留会清除待确认而不会切换，后续也可再次选择主主题', () => {
    const m = createManager({ root: join(base, 'keep') })
    const id = 'keep'
    initialTopic(m, id)
    assert.match(m.driftById(id, 'update').topic, /机械臂/)
    moveToCandidate(m, id)
    m.driftById(id, 'keep')
    assert.equal(m.stateById(id).pending, false)
    assert.match(m.stateById(id).topic, /机械臂/)
    assert.equal(m.topicNoticeFor(id), '')
    const other = 'two-switches'
    initialTopic(m, other)
    moveToCandidate(m, other)
    assert.match(m.driftById(other, 'update').topic, /冰岛/)
    for (const text of third) permitWrite(m, other, text)
    assert.equal(m.stateById(other).pending, true)
    assert.match(m.driftById(other, 'update').topic, /山水|田园诗/)
    assert.doesNotMatch(archiveFile(m, other, 'memory.md'), /冰岛|机械臂/)
  })

  await check('保留主主题时，冷却期只暂停切换提醒，主主题摘要仍按话题筛选', async () => {
    const root = join(base, 'keep-summary')
    const id = 'keep-summary'
    const m = createManager({ root })
    initialTopic(m, id)
    moveToCandidate(m, id)
    const currentDecision = original + ' 决定把本轮验收更新为 AMBER-8124。'
    record(m, id, user(currentDecision))
    assert.match(m.textFor({ session: { id } }), /AMBER-8124/)
    assert.equal(m.driftById(id, 'keep').driftApplied, true)
    const asideSeq = permitWrite(m, id, subsequent[2])
    permitWrite(m, id, '决定安排冬季冰岛冰川旅行，核对徒步装备、盐水蓝湖和雪地租车。')
    record(m, id, { type: 'assistant/message', data: { role: 'assistant', content: '冰岛旅游的住宿安排使用 ASIDE-9172。' } })
    assert.equal(m.stateById(id).pending, false)
    assert.equal(m.topicNoticeFor(id), '')

    const restarted = createManager({ root })
    const nextDecision = original + ' 决定增加第二阶段验收编号 JADE-2891。'
    record(restarted, id, user(nextDecision))
    simulatedCompactions(restarted, id, 6, 5)
    const digest = restarted.textFor({ session: { id } })
    assert.match(digest, /AMBER-8124/)
    assert.match(digest, /JADE-2891/)
    assert.doesNotMatch(digest, /冰岛|ASIDE-9172/)
    const aside = await readEvidence(restarted.evidenceSource(id), { seq: asideSeq })
    assert.equal(aside.record.text, subsequent[2])
  })

  await check('Codex 和 Claude Code 在新消息触发待确认时立即提供提示', () => {
    for (const name of ['codex', 'claude-code']) {
      const root = join(base, 'prompt-' + name)
      const id = 'immediate-notice'
      const m = createManager({ root })
      initialTopic(m, id)
      m.setRuleById(id, 'cite-original', modernRule)
      function enter(n, prompt) {
        const script = fileURLToPath(new URL('../adapters/' + name + '/hook.mjs', import.meta.url))
        return execFileSync(process.execPath, [script], {
          env: { ...process.env, CA_HOME: root },
          encoding: 'utf8',
          input: JSON.stringify({ session_id: id, hook_event_name: 'UserPromptSubmit', turn_id: 'turn-' + n, prompt }),
          windowsHide: true,
          timeout: 15_000,
        }).trim()
      }
      const first = JSON.parse(enter(1, subsequent[0])).hookSpecificOutput.additionalContext
      const firstRequest = m.topicWritePendingFor(id).id
      m.resolveTopicWrite(id, firstRequest, 'write', subsequent[0])
      assert.equal(m.stateById(id).pending, false)
      const second = JSON.parse(enter(2, subsequent[1])).hookSpecificOutput.additionalContext
      assert.ok(first.startsWith(m.ruleContextFor(id)))
      assert.equal(first.includes('设为主要主题'), false)
      assert.ok(second.startsWith(m.ruleContextFor(id)))
      assert.match(second, /写入|归档/)
      assert.match(m.stateById(id).topic, /机械臂/)
      const secondRequest = m.topicWritePendingFor(id).id
      m.resolveTopicWrite(id, secondRequest, 'write', subsequent[1])
      const next = JSON.parse(enter(3, '回到机械臂数据归档，请核对验收。')).hookSpecificOutput.additionalContext
      assert.ok(next.startsWith(m.ruleContextFor(id)))
      assert.match(next, /本会话主题待确认/)
      cli(root, '../bin/ca.mjs', 'drift', '--session', id, '--action', 'update')
      assert.match(m.stateById(id).topic, /冰岛/)
      assert.equal(m.topicNoticeFor(id), '')
    }
  })

  await check('dsh-go 面板提示并接受用户明确切换', () => {
    const root = join(base, 'dsh-panel')
    process.env.CA_HOME = root
    const m = createManager({ root })
    const host = attachDshGoMock()
    const id = 'panel'
    initialTopic(m, id)
    const panel = host.panels.get('archive')
    assert.doesNotMatch(panel.actions.update({ sessionId: id }).toast, /已切换|已按新主题/)
    moveToCandidate(m, id)
    assert.match(host.panelState(id).statusText, /主要主题切换待确认/)
    const action = panel.actions.update({ sessionId: id })
    assert.match(action.toast, /已切换|已按新主题/)
    assert.match(m.stateById(id).topic, /冰岛/)
    assert.doesNotMatch(host.panelState(id).statusText, /主要主题切换待确认/)
  })

  const passed = results.filter((item) => item.ok).length
  console.log(JSON.stringify({ ok: passed === results.length, passed, total: results.length, results }, null, 2))
  if (passed !== results.length) process.exitCode = 1
} finally {
  if (originalRoot === undefined) delete process.env.CA_HOME
  else process.env.CA_HOME = originalRoot
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
