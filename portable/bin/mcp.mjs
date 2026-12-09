#!/usr/bin/env node
import { createManager } from '../lib/core.js'
import { createInterface } from 'node:readline'
import { messageEvent, requireSession, simulation } from './operations.mjs'

const archive = createManager()
const PROTOCOL = '2024-11-05'
const session = { type: 'string', minLength: 1, description: '当前宿主提供的会话 ID。' }
const definitions = [
  tool('status', '查看指定会话的存档状态。', { session }),
  tool('digest', '只读查询指定会话的存档摘要。', { session }),
  tool('ingest', '将获授权保存的文本写入已启用的会话。', {
    session,
    role: { type: 'string', enum: ['user', 'assistant', 'tool'] },
    text: { type: 'string', minLength: 1 },
  }, ['text']),
  tool('compact', '记录手工检查点。宿主真实压缩次数独立计量。', {
    session, summary: { type: 'string' },
  }),
  tool('toggle', '明确开启或关闭指定会话的存档。', {
    session, enabled: { type: 'boolean' },
  }, ['enabled']),
  tool('drift', '用户明确确认后，更新画像或保留旧画像。', {
    session, action: { type: 'string', enum: ['update', 'keep'] },
  }, ['action']),
  tool('sim', '在独立临时目录测试合成事件，并清理生成的模拟数据。', {
    n: { type: 'integer', minimum: 1, maximum: 1000 },
  }),
]
const tools = new Map(definitions.map((definition) => [definition.name, definition]))

function tool(name, description, properties, required = []) {
  return {
    name: 'context_archive_' + name,
    description,
    inputSchema: {
      type: 'object',
      properties,
      required: process.env.CA_SESSION_ID?.trim() || !properties.session ? required : ['session', ...required],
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
    case 'context_archive_ingest':
      return checkWrite(archive.ingest(id, messageEvent(args.role ?? 'user', args.text, 'mcp')))
    case 'context_archive_compact':
      return checkWrite(archive.ingest(id, { type: 'checkpoint', source: 'mcp', data: { summary: args.summary || '' } }))
    case 'context_archive_toggle':
      return { session: id, enabled: archive.setEnabled(id, args.enabled) }
    case 'context_archive_drift': {
      const current = archive.stateById(id)
      if (!current.enabled || !current.pending) throw new Error('没有已启用且待确认的主题偏移。')
      const changed = archive.driftById(id, args.action)
      if (!changed || changed.pending) throw new Error('主题偏移处理未完成。')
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
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
}

createInterface({ input: process.stdin }).on('line', (line) => {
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
    return send(id, { result: { protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 'context-archive', version: '0.4.0' } } })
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
    return send(id, { result: { content: content(execute(definition.name, args)) } })
  } catch (error) {
    return send(id, { result: { content: content(error.message), isError: true } })
  }
})
