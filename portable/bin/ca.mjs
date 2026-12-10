#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { createManager } from '../lib/core.js'
import { readEvidence, searchEvidence } from '../lib/evidence.js'
import { applyTopicWrite, changeEntry, checkSessionProse, checkSessionReply, messageEvent, messageRoles, requireSession, simulation, usingCurrentEvidence } from './operations.mjs'

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const argv = process.argv.slice(2)
const cmd = argv.shift() || 'help'
const explicitSessionCommands = new Set([
  'rules', 'rule-set', 'rule-remove', 'notes', 'note-set', 'note-remove', 'topic-write', 'prose-check', 'reply-check', 'search', 'read',
])

function opt(name, fallback) {
  const flag = '--' + name
  const index = argv.findIndex((arg) => arg === flag || arg.startsWith(flag + '='))
  if (index < 0) return fallback
  if (argv[index] !== flag) return argv[index].slice(flag.length + 1)
  const value = argv[index + 1]
  return value && !value.startsWith('--') ? value : true
}

function print(value) {
  process.stdout.write(typeof value === 'string' ? value + '\n' : JSON.stringify(value, null, 2) + '\n')
}

function integerOpt(name) {
  const value = opt(name)
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('--' + name + ' 需要非负整数。')
  }
  return Number(value)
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
  'context-archive ' + version + ' — 本地会话存档',
  '  ca status  --session ID [--json]',
  '  ca digest  --session ID',
  '  ca rules  --session ID [--json]',
  '  ca rule-set --session ID --id RULE_ID --text "..." [--hard|--soft] [--confirm 确认码]',
  '  ca rule-remove --session ID --id RULE_ID [--confirm 确认码]',
  '  ca reply-check --session ID (--stdin 或 --text "候选回复")',
  '  ca prose-check --session ID (--stdin 或 --text "小说正文")',
  '  ca notes --session ID [--json]',
  '  ca note-set --session ID --id NOTE_ID --text "..." [--confirm 确认码]',
  '  ca note-remove --session ID --id NOTE_ID [--confirm 确认码]',
  '  ca topic-write --session ID --request 请求ID --action write --text "用户原始内容"',
  '  ca topic-write --session ID --request 请求ID --action skip',
  '  ca search --session ID [--query "..."] [--role user|assistant|tool]',
  '            [--mode exact|ranked] [--order earliest|latest|relevance]',
  '            [--before-seq N] [--after-seq N] [--limit N]',
  '            省略 --query 时按指定顺序浏览证据。',
  '  ca read --session ID --seq N [--offset N] [--limit N]',
  '  ca ingest  --session ID --role user|assistant|tool --text "..."',
  '  ca ingest  --session ID --jsonl [events.jsonl]',
  '  ca compact --session ID [--summary "..."]  记录手工检查点',
  '  ca toggle|on|off --session ID',
  '  ca drift   --session ID --action update|keep   切换主要主题或保留当前主题',
  '  ca sessions',
  '  ca sim     [--n 1000]',
  '  ca mcp',
  '',
  '规则、备注、主题写入确认和证据命令需要 --session。其他会话命令也可用 CA_SESSION_ID 指定会话。',
  '规则和备注变更先预览。用户确认前后内容后，再提供本次变更的确认码。',
  '新会话默认关闭。',
  '主题画像默认在宿主确认完成 5 次上下文压缩后生成。消息、会话和手工检查点不计入。',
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

  if (cmd === '--version') return print(version)

  const m = createManager()
  if (cmd === 'sessions') return print(m.listSessions().join('\n'))
  const session = requireSession(opt('session', explicitSessionCommands.has(cmd) ? null : undefined))
  if (cmd === 'status') {
    const state = m.stateById(session)
    const { topicWritePending } = state
    if (opt('json')) return print(state)
    return print([
      '存档状态：' + (state.enabled ? '开' : '关'),
      '会话：' + session,
      '宿主确认完成的压缩：' + (state.compressions || 0) + ' 次',
      '手工检查点：' + (state.checkpoints || 0) + ' 次',
      '主题画像门槛：' + state.threshold + ' 次已确认压缩',
      '主要主题：' + (state.topic || '尚未识别'),
      '摘要：' + (state.memoryChars || 0) + ' 字',
      '新话题写入确认：' + (topicWritePending?.id || '无'),
      '主要主题切换确认：' + (!topicWritePending && state.pending ? (state.pendingTopic || '近期讨论') : '无'),
      '目录：' + state.folder,
    ].join('\n'))
  }
  if (cmd === 'digest') {
    const state = m.stateById(session)
    const digest = m.textFor({ session: { id: session } }, { allowInitial: true })
    return print(digest || (state.enabled ? '暂无可读取的存档摘要。' : '本会话存档已关闭。'))
  }
  if (cmd === 'rules' || cmd === 'notes') {
    const items = cmd === 'rules' ? m.rulesById(session) : m.notesById(session)
    if (opt('json')) return print(items)
    const label = cmd === 'rules' ? '规则' : '备注'
    return print(items.length ? items.map(({ id, text, hard }) => id + '\t' + (hard ? '【硬性】' : '') + text).join('\n') : '本会话没有已保存的' + label + '。')
  }
  if (['rule-set', 'rule-remove', 'note-set', 'note-remove'].includes(cmd)) {
    const [collection, mode] = cmd.split('-')
    const hardFlag = opt('hard')
    const softFlag = opt('soft')
    if ((hardFlag !== undefined && hardFlag !== true) || (softFlag !== undefined && softFlag !== true) ||
        (hardFlag && softFlag)) throw new Error('--hard 和 --soft 是互斥开关。')
    const hard = hardFlag ? true : softFlag ? false : undefined
    return print(changeEntry(m, {
      session, collection, mode, id: opt('id'), text: opt('text'), confirmation: opt('confirm'), hard,
    }))
  }
  if (cmd === 'prose-check' || cmd === 'reply-check') {
    const text = opt('text')
    const check = cmd === 'prose-check' ? checkSessionProse : checkSessionReply
    if (!argv.includes('--stdin') && typeof text === 'string') return print(check(m, session, text))
    if (argv.includes('--stdin') && text === undefined) return print(check(m, session, readFileSync(0, 'utf8')))
    throw new Error('请用 --stdin 或 --text 提供要校验的文本。')
  }

  if (cmd === 'topic-write') {
    return print(applyTopicWrite(m, session, opt('request'), opt('action'), opt('text')))
  }
  if (cmd === 'search') {
    const query = opt('query')
    if (query !== undefined && (typeof query !== 'string' || !query.trim())) throw new Error('--query 需要非空文本。')
    const role = opt('role')
    if (role !== undefined && !messageRoles.includes(role)) throw new Error('--role 必须是 user、assistant 或 tool。')
    return print(await usingCurrentEvidence(m, session, searchEvidence, {
      query, role, order: opt('order'), mode: opt('mode'),
      beforeSeq: integerOpt('before-seq'), afterSeq: integerOpt('after-seq'), limit: integerOpt('limit'),
    }))
  }
  if (cmd === 'read') {
    const seq = integerOpt('seq')
    if (seq === undefined) throw new Error('缺少 --seq。')
    return print(await usingCurrentEvidence(m, session, readEvidence, { seq, offset: integerOpt('offset'), limit: integerOpt('limit') }))
  }
  if (cmd === 'ingest') {
    if (!m.isEnabled(session)) throw new Error('本会话存档已关闭，未写入。')
    const events = readEvents()
    const results = events.map((event) => m.ingest(session, event))
    const written = results.filter((result) => result.recorded).length
    const failed = results.filter((result) => !result.accepted && !['duplicate', 'topic-write-pending'].includes(result.reason))
    const topicWritePending = m.topicWritePendingFor(session)
    if (opt('json')) print({ session, written, ignored: results.length - written, topicWritePending, results })
    else {
      print('已写入 ' + written + ' 条，未写入 ' + (results.length - written) + ' 条。')
      if (topicWritePending) print('新话题写入待确认，请求 ID ' + topicWritePending.id + '。')
    }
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
    const current = m.stateById(session)
    if (!current.enabled) throw new Error('本会话存档已关闭，未更新画像。')
    if (current.topicWritePending) throw new Error('请先处理新话题的写入确认。')
    if (!current.pending) throw new Error('当前没有待确认的主题偏移。')
    const state = m.driftById(session, action)
    if (!state?.driftApplied) throw new Error('主题选择未生效。请先查看当前状态。')
    return print((action === 'update' ? '已切换主要主题。' : '已保留当前主题。') + '主要主题：' + (state.topic || '无'))
  }
  throw new Error('未知命令：' + cmd)
}

try { await main() } catch (error) {
  process.stderr.write('context-archive: ' + error.message + '\n')
  process.exitCode = 1
}
