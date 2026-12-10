#!/usr/bin/env node
import { createManager } from '../lib/core.js'
import { readEvidence, searchEvidence } from '../lib/evidence.js'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import {
  applyTopicWrite, changeEntry, checkSessionProse, checkSessionReply, confirmationPattern, entryIdPattern, messageEvent, messageRoles,
  requireSession, simulation, usingCurrentEvidence,
} from './operations.mjs'

const archive = createManager()
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const PROTOCOL = '2024-11-05'
const session = { type: 'string', pattern: '\\S', description: '当前宿主提供的会话 ID。' }
const entryKey = { type: 'string', pattern: entryIdPattern }
const entryText = { type: 'string', pattern: '\\S', maxLength: 1200, description: '最多 1200 个 UTF-16 代码单元。' }
const confirmation = {
  type: 'string', pattern: confirmationPattern,
  description: '展示本次变更预览并得到用户明确同意后，填入该预览返回的确认码。',
}
const sequence = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }
const explicitSessionTools = new Set([
  'rules', 'rule_set', 'rule_remove', 'notes', 'note_set', 'note_remove', 'topic_write', 'check_prose', 'check_reply', 'search', 'read',
])
const definitions = [
  tool('status', '查看会话状态、新话题写入审批、主要主题及切换确认。默认累计 5 次宿主确认完成的上下文压缩生成主题画像，手工检查点另计。', { session }),
  tool('digest', '只读查询指定会话的存档摘要。', { session }),
  tool('rules', '列出指定会话中明确保存的规则。', { session }),
  tool('rule_set', '预览新增或替换会话规则。展示前后内容并得到用户明确同意后，再提供该预览的 confirmation 提交。', {
    session, id: entryKey, text: entryText, confirmation,
    hard: { type: 'boolean', description: '用户明确设为硬性规则时填 true，改回普通规则时填 false。省略沿用现有类型。' },
  }, ['id', 'text']),
  tool('rule_remove', '预览删除指定会话规则。展示前后内容并得到用户明确同意后，再提供该预览的 confirmation 提交。', {
    session, id: entryKey, confirmation,
  }, ['id']),
  tool('check_reply', '按本会话已确认的硬性规则，只读检查候选回复。pass 和 fail 是程序核对结果，review 表示需要助手按规则复核。', {
    session, text: { type: 'string', maxLength: 12000 },
  }, ['text']),
  tool('check_prose', '只读验收即将发送的小说正文。按已确认的本会话字数规则计算汉字数并返回 pass。只传最终正文候选，失败时修改后再核对。', {
    session, text: { type: 'string', maxLength: 12000 },
  }, ['text']),
  tool('notes', '列出指定会话的手工备注。', { session }),
  tool('note_set', '预览新增或修改手工备注。展示前后内容并得到用户明确同意后，再提供该预览的 confirmation 提交。', {
    session, id: entryKey, text: entryText, confirmation,
  }, ['id', 'text']),
  tool('note_remove', '预览删除指定手工备注。展示前后内容并得到用户明确同意后，再提供该预览的 confirmation 提交。', {
    session, id: entryKey, confirmation,
  }, ['id']),
  tool('topic_write', '用户明确确认本条新话题内容后，用 write 写入或用 skip 跳过。写入须提供待确认的用户完整原文。此步骤独立于主要主题切换。', {
    session, request: { type: 'string', pattern: '\\S' },
    action: { type: 'string', enum: ['write', 'skip'] },
    text: { type: 'string', pattern: '\\S' },
  }, ['request', 'action']),
  tool('search', '搜索指定会话已提交的证据。省略 query 可按角色和顺序浏览，结果包含序号与可追溯来源。', {
    session,
    query: { type: 'string', pattern: '\\S', maxLength: 500 },
    role: { type: 'string', enum: messageRoles },
    order: { type: 'string', enum: ['earliest', 'latest', 'relevance'] },
    mode: { type: 'string', enum: ['exact', 'ranked'] },
    before_seq: sequence,
    after_seq: sequence,
    limit: { type: 'integer', minimum: 1, maximum: 20 },
  }),
  tool('read', '按序号读取指定会话已经存档的证据片段。', {
    session, seq: sequence, offset: sequence,
    limit: { type: 'integer', minimum: 1, maximum: 4000 },
  }, ['seq']),
  tool('ingest', '将获授权保存的文本写入已启用的会话。', {
    session,
    role: { type: 'string', enum: messageRoles },
    text: { type: 'string', minLength: 1 },
  }, ['text']),
  tool('compact', '记录手工检查点。宿主真实压缩次数独立计量。', {
    session, summary: { type: 'string' },
  }),
  tool('toggle', '明确开启或关闭指定会话的存档。', {
    session, enabled: { type: 'boolean' },
  }, ['enabled']),
  tool('drift', '用户确认后，用 update 切换为主要主题，或用 keep 保留当前主题。', {
    session, action: { type: 'string', enum: ['update', 'keep'] },
  }, ['action']),
  tool('sim', '在独立临时目录测试合成事件，并清理生成的模拟数据。', {
    n: { type: 'integer', minimum: 1, maximum: 1000 },
  }),
]
const tools = new Map(definitions.map((definition) => [definition.name, definition]))

function tool(name, description, properties, required = []) {
  const mustSpecifySession = properties.session && (explicitSessionTools.has(name) || !process.env.CA_SESSION_ID?.trim())
  return {
    name: 'context_archive_' + name,
    description,
    inputSchema: {
      type: 'object',
      properties,
      required: mustSpecifySession ? ['session', ...required] : required,
      additionalProperties: false,
    },
  }
}

function validate(args, schema) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('工具参数需要 JSON 对象。')
  for (const name of schema.required) {
    if (!Object.hasOwn(args, name)) throw new Error('缺少参数 ' + name + '。')
  }
  for (const [name, value] of Object.entries(args)) {
    const property = schema.properties[name]
    if (!property || !Object.hasOwn(schema.properties, name)) throw new Error('未识别的参数 ' + name + '。')
    const matchesType = property.type === 'integer' ? Number.isSafeInteger(value) : typeof value === property.type
    if (!matchesType || (property.enum && !property.enum.includes(value)) ||
      (property.minLength !== undefined && value.length < property.minLength) ||
      (property.maxLength !== undefined && Array.from(value).length > property.maxLength) ||
      (property.pattern && !new RegExp(property.pattern).test(value)) ||
      (property.minimum !== undefined && value < property.minimum) ||
      (property.maximum !== undefined && value > property.maximum)) {
      throw new Error('参数 ' + name + ' 无效。')
    }
  }
}

function checkWrite(result) {
  if (!result.accepted && result.reason !== 'duplicate') throw new Error('存档未写入，原因：' + result.reason)
  return result
}

function execute(name, args) {
  if (name === 'context_archive_sim') return simulation(args.n ?? 100)
  const id = requireSession(args.session)
  switch (name) {
    case 'context_archive_status':
      return archive.stateById(id)
    case 'context_archive_digest': {
      const state = archive.stateById(id)
      return archive.textFor({ session: { id } }, { allowInitial: true }) ||
        (state.enabled ? '暂无可读取的存档摘要。' : '本会话存档已关闭。')
    }
    case 'context_archive_rules':
      return archive.rulesById(id)
    case 'context_archive_check_reply':
      return checkSessionReply(archive, id, args.text)
    case 'context_archive_check_prose':
      return checkSessionProse(archive, id, args.text)
    case 'context_archive_notes':
      return archive.notesById(id)
    case 'context_archive_rule_set':
    case 'context_archive_rule_remove':
    case 'context_archive_note_set':
    case 'context_archive_note_remove': {
      const [collection, mode] = name.slice('context_archive_'.length).split('_')
      return changeEntry(archive, {
        session: id, collection, mode, id: args.id, text: args.text, confirmation: args.confirmation, hard: args.hard,
      })
    }
    case 'context_archive_topic_write':
      return applyTopicWrite(archive, id, args.request, args.action, args.text)
    case 'context_archive_search':
      return usingCurrentEvidence(archive, id, searchEvidence, {
        query: args.query, role: args.role, order: args.order, mode: args.mode,
        beforeSeq: args.before_seq, afterSeq: args.after_seq, limit: args.limit,
      })
    case 'context_archive_read':
      return usingCurrentEvidence(archive, id, readEvidence, { seq: args.seq, offset: args.offset, limit: args.limit })
    case 'context_archive_ingest': {
      const result = archive.ingest(id, messageEvent(args.role ?? 'user', args.text, 'mcp'))
      if (result.reason === 'topic-write-pending') return result
      return checkWrite(result)
    }
    case 'context_archive_compact':
      return checkWrite(archive.ingest(id, { type: 'checkpoint', source: 'mcp', data: { summary: args.summary || '' } }))
    case 'context_archive_toggle':
      return { session: id, enabled: archive.setEnabled(id, args.enabled) }
    case 'context_archive_drift': {
      const current = archive.stateById(id)
      if (current.topicWritePending) throw new Error('请先处理新话题的写入确认。')
      if (!current.enabled || !current.pending) throw new Error('没有已启用且待确认的主题偏移。')
      const changed = archive.driftById(id, args.action)
      if (!changed?.driftApplied) throw new Error('主题选择未生效。请先查看当前状态。')
      return changed
    }
    default:
      throw new Error('未识别的工具。')
  }
}

function send(id, payload) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...payload }) + '\n')
}

function protocolError(id, code, message) {
  send(id, { error: { code, message } })
}

function content(value) {
  return [{ type: 'text', text: typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? 'null') }]
}

async function handle(line) {
  if (!line.trim()) return
  let request
  try { request = JSON.parse(line) } catch {
    return protocolError(null, -32700, 'Parse error')
  }
  if (request?.jsonrpc !== '2.0' || typeof request?.method !== 'string' || Array.isArray(request)) {
    return protocolError(request?.id ?? null, -32600, 'Invalid request')
  }
  if (!Object.hasOwn(request, 'id')) return
  const { id, method, params } = request
  if (method === 'initialize') {
    return send(id, { result: { protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 'context-archive', version } } })
  }
  if (method === 'ping') return send(id, { result: {} })
  if (method === 'tools/list') return send(id, { result: { tools: definitions } })
  if (method !== 'tools/call') return protocolError(id, -32601, 'Method not found')
  const definition = tools.get(params?.name)
  if (!definition) return protocolError(id, -32602, 'Unknown tool')
  const args = params.arguments === undefined ? {} : params.arguments
  try { validate(args, definition.inputSchema) } catch (error) {
    return protocolError(id, -32602, error.message)
  }
  try {
    const value = await execute(definition.name, args)
    return send(id, { result: { content: content(value) } })
  } catch (error) {
    return send(id, { result: { content: content(error.message), isError: true } })
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
for await (const line of input) await handle(line)
