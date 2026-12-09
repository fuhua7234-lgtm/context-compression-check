import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createManager } from '../lib/core.js'

export function requireSession(value = process.env.CA_SESSION_ID) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('需要明确的会话 ID。')
  return value
}

export function messageEvent(role, text, source) {
  if (!['user', 'assistant', 'tool'].includes(role)) throw new Error('role 必须是 user、assistant 或 tool。')
  if (typeof text !== 'string' || !text.trim()) throw new Error('需要非空的文本。')
  const type = { user: 'user/message', assistant: 'assistant/message', tool: 'tool/result' }[role]
  return { type, source, data: { role, content: text } }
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
