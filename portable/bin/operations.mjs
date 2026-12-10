import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createManager } from '../lib/core.js'
import { checkHardReply, hardRulesOf } from '../lib/hard-rules.js'
import { proseBounds, validateProse } from '../lib/prose.js'

export const messageRoles = Object.freeze(['user', 'assistant', 'tool'])
export const entryIdPattern = '^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$'
export const confirmationPattern = '^[a-f0-9]{64}$'
const entryId = new RegExp(entryIdPattern)
const confirmationId = new RegExp(confirmationPattern)

export function requireSession(value = process.env.CA_SESSION_ID) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('需要明确的会话 ID。')
  return value
}

export function messageEvent(role, text, source) {
  if (!messageRoles.includes(role)) throw new Error('role 必须是 user、assistant 或 tool。')
  if (typeof text !== 'string' || !text.trim()) throw new Error('需要非空的文本。')
  const type = { user: 'user/message', assistant: 'assistant/message', tool: 'tool/result' }[role]
  return { type, source, data: { role, content: text } }
}

export function changeEntry(manager, { session, collection, mode, id, text, confirmation, hard }) {
  if (typeof id !== 'string' || !entryId.test(id)) {
    throw new Error('记录 ID 使用 1 至 64 个 ASCII 字母、数字、点、下划线或短横线，首字符为字母或数字。')
  }
  if (mode === 'remove' && text !== undefined) throw new Error('删除记录时请省略文本。')
  if (hard !== undefined && (collection !== 'rule' || mode !== 'set' || typeof hard !== 'boolean')) {
    throw new Error('仅新增或修改规则时可以指定是否为硬性规则。')
  }
  const after = mode === 'set' && typeof text === 'string' ? text.replace(/\r\n?/g, '\n') : null
  if (mode === 'set' && (!after?.trim() || after.length > 1200 ||
      /[\u0000-\u0008\u000b-\u001f\u007f]/.test(after) || Buffer.from(after).toString('utf8') !== after)) {
    throw new Error('需要有效的非空文本，最多 1200 个 UTF-16 代码单元。')
  }
  const gate = manager.getSessionGate(session)
  if (!gate.enabled) throw new Error('请先开启本会话的存档。')
  const ruleSnapshot = collection === 'rule' ? manager.ruleSnapshotFor(session) : null
  const items = ruleSnapshot?.rules ?? manager.notesById(session)
  const previous = items.find((item) => item.id === id)
  const before = previous?.text ?? null
  const beforeHard = previous?.hard === true
  const afterHard = mode === 'set' && (hard ?? beforeHard)
  if (before === after && beforeHard === afterHard) {
    throw new Error(mode === 'remove' ? '找不到指定记录。' : '记录已是拟议内容。')
  }
  const operation = mode === 'remove' ? 'delete' : (before === null ? 'add' : 'edit')
  const proposal = { session, collection, operation, id, before, after }
  if (beforeHard || afterHard) Object.assign(proposal, { beforeHard, afterHard })
  const current = manager.getSessionGate(session)
  if (!current.enabled || current.epoch !== gate.epoch) throw new Error('会话存档状态已变化。请重新预览。')
  const binding = ['manual-change-v1', manager.root, gate.epoch, proposal]
  if (ruleSnapshot) binding.push(ruleSnapshot.revision)
  const ticket = createHash('sha256').update(JSON.stringify(binding)).digest('hex')
  if (confirmation === undefined) {
    return {
      ...proposal,
      pendingConfirmation: true,
      confirmation: ticket,
      message: '请展示这次变更的前后内容。收到用户明确同意后再用本确认码提交。',
    }
  }
  if (typeof confirmation !== 'string' || !confirmationId.test(confirmation) || confirmation !== ticket) {
    throw new Error('确认码与本次变更不匹配。请重新预览并等待用户确认。')
  }
  const expected = { expected: before, epoch: gate.epoch }
  if (ruleSnapshot) Object.assign(expected, { hard: beforeHard, revision: ruleSnapshot.revision })
  const result = collection === 'rule'
    ? (mode === 'remove' ? manager.removeRuleById(session, id, expected) : manager.setRuleById(session, id, after, expected, afterHard))
    : (mode === 'remove' ? manager.removeNoteById(session, id, expected) : manager.setNoteById(session, id, after, expected))
  return { ...proposal, pendingConfirmation: false, applied: true, items: result }
}

export function checkSessionReply(manager, session, text) {
  if (typeof text !== 'string' || Array.from(text).length > 12000) {
    throw new Error('回复须为文本，最多 12000 个 Unicode 字符。')
  }
  const prior = manager.getSessionGate(session)
  if (!prior.enabled) throw new Error('本会话存档已关闭。')
  const { rules, revision } = manager.ruleSnapshotFor(session)
  const results = checkHardReply(text, hardRulesOf(rules))
  const currentRevision = manager.rulesRevisionFor(session)
  const current = manager.getSessionGate(session)
  if (!current.enabled || current.epoch !== prior.epoch || currentRevision !== revision) {
    throw new Error('核对期间本会话的规则或存档状态已变化，请重新检查。')
  }
  return { session, results }
}

export function checkSessionProse(manager, session, text) {
  if (typeof text !== 'string' || Array.from(text).length > 12000) {
    throw new Error('正文须为文本，最多 12000 个 Unicode 字符。')
  }
  if (!manager.isEnabled(session)) throw new Error('本会话存档已关闭。')
  const bounds = proseBounds(manager.rulesById(session))
  if (!bounds) throw new Error('本会话尚无可校验的小说正文字数规则。请先确认保存 novel-word-count。')
  return { session, ...validateProse(text, bounds) }
}


export function applyTopicWrite(manager, session, request, action, text) {
  if (typeof request !== 'string' || !request.trim()) throw new Error('需要待确认写入的请求 ID。')
  if (!['write', 'skip'].includes(action)) throw new Error('action 必须是 write 或 skip。')
  if (action === 'write' && (typeof text !== 'string' || !text.trim())) {
    throw new Error('批准写入时需要用户原始内容。')
  }
  if (action === 'skip' && text !== undefined) throw new Error('跳过写入时请省略文本。')
  const result = manager.resolveTopicWrite(session, request, action, text)
  if (!result?.topicWriteApplied) throw new Error('写入选择未生效。请重新查看待确认请求。')
  const topicSwitchNotice = manager.topicNoticeFor(session)
  return topicSwitchNotice ? { ...result, topicSwitchNotice } : result
}

export async function usingCurrentEvidence(manager, session, operation, options) {
  const source = manager.evidenceSource(session)
  const result = await operation(source, options)
  if (source.enabled) {
    const current = manager.getSessionGate(session)
    if (!current.enabled || current.epoch !== source.epoch) {
      throw new Error('检索期间会话存档状态已改变，请重新查询。')
    }
  }
  return result
}

export function simulation(n) {
  if (!Number.isSafeInteger(n) || n < 1 || n > 100000) throw new Error('n 必须是 1 至 100000 之间的整数。')
  const root = mkdtempSync(join(tmpdir(), 'context-archive-sim-'))
  try {
    const m = createManager({ root })
    const session = 'sim'
    m.setEnabled(session, true)
    const started = Date.now()
    for (let i = 1; i <= n; i++) {
      m.ingest(session, messageEvent('user', '第 ' + i + ' 轮：合成测试消息，沿用存档目标与约束。', 'simulation'))
      if (i % 7 === 0) {
        m.ingest(session, { type: 'compaction/end', source: 'simulation', sourceEventId: String(i) })
      }
    }
    const { compressions, checkpoints, profileVersion } = m.stateById(session)
    return { n, compressions, checkpoints, profileVersion, elapsedMs: Date.now() - started }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
