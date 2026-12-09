#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { createManager } from '../lib/core.js'
import { messageEvent, requireSession, simulation } from './operations.mjs'

const argv = process.argv.slice(2)
const cmd = argv.shift() || 'help'

function opt(name, fallback) {
  const index = argv.indexOf('--' + name)
  if (index < 0) return fallback
  const value = argv[index + 1]
  return value && !value.startsWith('--') ? value : true
}

function print(value) {
  process.stdout.write(typeof value === 'string' ? value + '\n' : JSON.stringify(value, null, 2) + '\n')
}

function readEvents() {
  const role = opt('role', 'user')
  const jsonl = opt('jsonl')
  if (jsonl === undefined) return [messageEvent(role, opt('text'), 'cli')]
  const data = readFileSync(jsonl === true ? 0 : jsonl, 'utf8')
  return data.split(/\r?\n/).flatMap((line, index) => {
    if (!line.trim()) return []
    let record
    try { record = JSON.parse(line) } catch { throw new Error('JSONL 第 ' + (index + 1) + ' 行格式无效。') }
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new Error('JSONL 第 ' + (index + 1) + ' 行需要 JSON 对象。')
    }
    if (typeof record.type === 'string' && record.data && typeof record.data === 'object') {
      return [{ ...record, source: typeof record.source === 'string' ? record.source : 'cli' }]
    }
    return [messageEvent(record.role ?? role, record.text, 'cli')]
  })
}

const HELP = [
  'context-archive 0.4.0 — 本地会话存档',
  '  ca status  --session ID [--json]',
  '  ca digest  --session ID',
  '  ca ingest  --session ID --role user|assistant|tool --text "..."',
  '  ca ingest  --session ID --jsonl [events.jsonl]',
  '  ca compact --session ID [--summary "..."]  记录手工检查点',
  '  ca toggle|on|off --session ID',
  '  ca drift   --session ID --action update|keep',
  '  ca sessions',
  '  ca sim     [--n 1000]',
  '  ca mcp',
  '',
  '会话 ID 可由 CA_SESSION_ID 显式配置。新会话默认关闭。',
  '存档根依次取 CA_HOME、DSH_HOME/context-archive、~/.context-archive。',
].join('\n')

async function main() {
  if (['help', '--help', '-h'].includes(cmd)) return print(HELP)
  if (cmd === 'mcp') return import('./mcp.mjs')
  if (cmd === 'sim') {
    const report = simulation(Number(opt('n', argv[0] || 100)))
    print('已模拟 ' + report.n + ' 条用户事件，已记录 ' + report.compressions + ' 次合成压缩。')
    return print(report)
  }

  if (cmd === '--version') return print('0.4.0')

  const m = createManager()
  if (cmd === 'sessions') return print(m.listSessions().join('\n'))
  const session = requireSession(opt('session'))
  if (cmd === 'status') {
    const state = m.stateById(session)
    if (opt('json')) return print(state)
    return print([
      '存档状态：' + (state.enabled ? '开' : '关'),
      '会话：' + session,
      '检测到的压缩：' + (state.compressions || 0) + ' 次',
      '手工检查点：' + (state.checkpoints || 0) + ' 次',
      '主题：' + (state.topic || '尚未识别'),
      '摘要：' + (state.memoryChars || 0) + ' 字',
      '偏移：' + (state.pending ? '需要确认' : '无'),
      '目录：' + state.folder,
    ].join('\n'))
  }
  if (cmd === 'digest') {
    const state = m.stateById(session)
    const digest = m.textFor({ session: { id: session } }, { allowInitial: true })
    return print(digest || (state.enabled ? '暂无可读取的存档摘要。' : '本会话存档已关闭。'))
  }
  if (cmd === 'ingest') {
    if (!m.isEnabled(session)) throw new Error('本会话存档已关闭，未写入。')
    const events = readEvents()
    const results = events.map((event) => m.ingest(session, event))
    const written = results.filter((result) => result.recorded).length
    const failed = results.filter((result) => !result.accepted && result.reason !== 'duplicate')
    if (opt('json')) print({ session, written, ignored: results.length - written, results })
    else print('已写入 ' + written + ' 条，忽略 ' + (results.length - written) + ' 条。')
    if (failed.length) process.exitCode = 1
    return
  }
  if (cmd === 'compact') {
    const summary = opt('summary', '')
    if (typeof summary !== 'string') throw new Error('--summary 需要文本。')
    const result = m.ingest(session, { type: 'checkpoint', source: 'cli', data: { summary } })
    if (!result.recorded) throw new Error('未写入检查点，原因：' + result.reason)
    return print('已记录一次手工检查点。')
  }
  if (['toggle', 'on', 'off'].includes(cmd)) {
    const enabled = cmd === 'toggle' ? m.toggle(session) : m.setEnabled(session, cmd === 'on')
    return print('本会话存档已' + (enabled ? '开启' : '关闭') + '（' + session + '）')
  }
  if (cmd === 'drift') {
    const action = opt('action')
    if (!['update', 'keep'].includes(action)) throw new Error('--action 必须是 update 或 keep。')
    if (!m.isEnabled(session)) throw new Error('本会话存档已关闭，未更新画像。')
    if (!m.stateById(session).pending) throw new Error('当前没有待确认的主题偏移。')
    const state = m.driftById(session, action)
    if (!state || state.pending) throw new Error('主题偏移处理未完成。')
    return print('偏移已处理。当前主题：' + (state.topic || '无'))
  }
  throw new Error('未知命令：' + cmd)
}

try { await main() } catch (error) {
  process.stderr.write('context-archive: ' + error.message + '\n')
  process.exitCode = 1
}
