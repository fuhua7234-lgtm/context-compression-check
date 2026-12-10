import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createManager } from '../lib/core.js'

const nonBlank = (value) => typeof value === 'string' && value.trim().length > 0
const hash = (value) => createHash('sha256').update(value).digest('hex')

function readMarker(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'))
    return nonBlank(value?.token) ? value : null
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function writeMarker(path, marker) {
  const temporary = path + '.' + randomUUID()
  try {
    writeFileSync(temporary, JSON.stringify(marker), { mode: 0o600, flag: 'wx' })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function eventIdentity(input, name) {
  if (name.endsWith('Compact')) return nonBlank(input.compaction_id) ? input.compaction_id : ''
  if (name === 'UserPromptSubmit') return [input.message_id, input.event_id, input.turn_id].find(nonBlank) ?? ''
  return ''
}

function topicWriteNotice({ id }) {
  return [
    '# 新话题写入待确认',
    '询问用户是否愿意把这条新话题内容写入当前会话的本地归档，并等待明确答复。',
    '请求 ID ' + id + '。得到同意后以 write 提交该条用户原始内容，选择不保存时以 skip 关闭本请求。',
    '主要主题照旧。切换主要主题需要另一次明确确认。',
  ].join('\n')
}

export function archiveHook(source, input) {
  const session = input?.session_id
  const name = input?.hook_event_name
  if (!nonBlank(session)) return undefined
  if (!['UserPromptSubmit', 'Stop', 'PreCompact', 'PostCompact', 'SessionStart'].includes(name)) return undefined

  const archive = createManager()
  const gate = archive.getSessionGate(session)
  if (!gate.enabled) return undefined

  if (name === 'SessionStart') {
    if (input.source !== 'compact') return undefined
    const digest = archive.textFor({ session: { id: session } }, { allowInitial: true })
    if (!digest) return undefined
    return { hookSpecificOutput: { hookEventName: name, additionalContext: digest } }
  }

  const kind = name.endsWith('Compact') ? 'compaction' : 'turn'
  const folder = join(archive.root, '.hook-events')
  const path = join(folder, hash(source + '\0' + session) + '-' + kind + '.json')
  const hostId = eventIdentity(input, name)
  const trigger = input.trigger === 'manual' ? 'manual' : 'auto'
  const matching = (marker) => marker?.epoch === gate.epoch &&
    (!marker.hostId || !hostId || marker.hostId === hostId) &&
    (kind !== 'compaction' || marker.trigger === trigger) &&
    (!marker.turnId || !input.turn_id || marker.turnId === input.turn_id)

  if (name === 'PreCompact') {
    const marker = readMarker(path)
    if (matching(marker) && ((hostId && marker.hostId === hostId) ||
      (nonBlank(input.event_id) && marker.preEventId === input.event_id))) return undefined
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    writeMarker(path, { token: randomUUID(), hostId, turnId: input.turn_id, preEventId: input.event_id, trigger, epoch: gate.epoch })
    return undefined
  }

  if (name === 'UserPromptSubmit') {
    if (!nonBlank(input.prompt)) return undefined
    const token = hostId ? hash(hostId) : randomUUID()
    const result = archive.ingest(session, {
      type: 'user/message',
      source,
      sourceEventId: 'prompt:' + token,
      epoch: gate.epoch,
      data: { role: 'user', content: input.prompt },
    })
    const held = result.reason === 'topic-write-pending'
    if (result.recorded || held) {
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      writeMarker(path, { token, hostId, turnId: input.turn_id, epoch: gate.epoch, replySuppressed: held })
    }
    if (!result.recorded && !held && result.reason !== 'duplicate') return undefined
    const writePending = archive.topicWritePendingFor(session)
    const notice = writePending ? topicWriteNotice(writePending) : archive.topicNoticeFor(session)
    const additionalContext = [archive.ruleContextFor(session), notice]
      .filter(Boolean)
      .join('\n\n')
    if (!additionalContext) return undefined
    const current = archive.getSessionGate(session)
    if (!current.enabled || current.epoch !== gate.epoch) return undefined
    return { hookSpecificOutput: { hookEventName: name, additionalContext } }
  }

  const marker = readMarker(path)
  if (!matching(marker)) return undefined
  if (name === 'PostCompact') {
    archive.ingest(session, {
      type: 'compaction/end',
      source,
      sourceEventId: 'compaction:' + marker.token,
      epoch: marker.epoch,
      data: { trigger, compactionId: marker.token },
    })
  } else if (!marker.replySuppressed && nonBlank(input.last_assistant_message)) {
    archive.ingest(session, {
      type: 'assistant/message',
      source,
      sourceEventId: 'reply:' + marker.token + ':' + hash(input.last_assistant_message),
      epoch: marker.epoch,
      data: { role: 'assistant', content: input.last_assistant_message },
    })
  }
  return undefined
}

export function runArchiveHook(source, raw) {
  let name
  let response
  try {
    const input = JSON.parse(raw)
    name = input?.hook_event_name
    response = archiveHook(source, input)
  } catch (error) {
    const reason = typeof error.code === 'string' ? ' (' + error.code + ')' : ''
    process.stderr.write('context-archive: ' + source + ' hook did not complete' + reason + '.\n')
  }
  if (source === 'codex' && name === 'Stop') response ??= {}
  if (response) process.stdout.write(JSON.stringify(response) + '\n')
}
