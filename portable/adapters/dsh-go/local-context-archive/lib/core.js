// Session archive for host hooks, CLI, and MCP. Reads never initialize archives.
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { clip, cleanText, contextExcerpt, firstSentence, isBoilerplate, quoteExcerpt, redact, terms } from './text.js'
import { buildMemory, buildProfile, driftOf, emptyProfile } from './profile.js'
import {
  atomicWrite, commit, digestId, fileSize, isArchiveFolder, prepareJournal, readFactTail, readJson,
  readText, recover, withArchiveLock, writeConfig,
} from './storage.js'

const USER_KEEP = 20
const TOOL_KEEP = 12
const ASSISTANT_KEEP = 6
const FACT_KEEP = 500
const PENDING_MAX = 80
const RECENT_SOURCE_IDS = 128

export const DEFAULT_CONFIG = Object.freeze({
  sessions: Object.freeze({}),
  profileThreshold: 5,
  maxMemoryChars: 3000,
  driftThreshold: 0.18,
  driftStreak: 2,
  journalMaxBytes: 20 * 1024 * 1024,
})

const closed = Object.freeze({ enabled: false, enabledAt: 0, epoch: '', interrupted: false })

function idOf(value) {
  const id = typeof value === 'string' ? value : ''
  if (!id.trim()) throw new Error('An explicit archive session ID is required')
  if (Buffer.from(id).toString('utf8') !== id) throw new Error('Archive session ID contains malformed Unicode')
  return id
}

function stamp(value) {
  const date = new Date(Number(value) || Date.now())
  return Number.isFinite(date.valueOf()) ? date.toISOString() : new Date().toISOString()
}

function pushBounded(list, item, cap) {
  list.push(item)
  if (list.length > cap) list.splice(0, list.length - cap)
}

function messageText(data) {
  const value = data?.message?.content ?? data?.content ?? data?.text
  if (typeof value === 'string') return redact(value)
  if (!Array.isArray(value)) return ''
  return redact(value.map((part) => {
    if (typeof part === 'string') return part
    if (part?.type === 'text') return part.text ?? ''
    return part?.type ? '（未保存的非文本内容：' + part.type + '）' : ''
  }).filter(Boolean).join('\n'))
}

export function isCompressTool(name) {
  return /(^|[/:._-])compress$/i.test(String(name ?? '')) && !/decompress/i.test(String(name ?? ''))
}

export function createManager({ root, configPath } = {}) {
  const defaultRoot = process.env.CA_HOME || (process.env.DSH_HOME
    ? join(process.env.DSH_HOME, 'context-archive')
    : join(homedir(), '.context-archive'))
  const rootDir = resolve(root || defaultRoot)
  const cfgPath = configPath || join(rootDir, 'config.json')
  const initialConfig = readJson(cfgPath) || {}
  const config = { ...DEFAULT_CONFIG, ...initialConfig, sessions: { ...initialConfig.sessions } }
  config.profileThreshold = Math.max(1, Math.min(50, Number(config.profileThreshold) || 5))
  config.maxMemoryChars = Math.max(600, Math.min(12000, Number(config.maxMemoryChars) || 3000))
  config.driftThreshold = Math.max(0.01, Math.min(0.9, Number(config.driftThreshold) || 0.18))
  config.driftStreak = Math.max(1, Math.min(10, Number(config.driftStreak) || 2))
  const sessions = new Map()

  function diskConfig() {
    const disk = readJson(cfgPath) || {}
    return { ...disk, sessions: Object.assign(Object.create(null), disk.sessions) }
  }

  function gateFor(id, disk) {
    const record = disk.sessions[id]
    if (record === true) return { enabled: true, enabledAt: 0, epoch: 'legacy-session', interrupted: false }
    if (!record || typeof record !== 'object') return closed
    return {
      enabled: record.enabled === true,
      enabledAt: Number(record.enabledAt) || 0,
      epoch: typeof record.epoch === 'string' ? record.epoch : '',
      interrupted: record.interrupted === true,
    }
  }

  function getSessionGate(id) {
    return gateFor(idOf(id), diskConfig())
  }

  function canonicalDir(id) {
    return join(rootDir, 's-' + digestId(id))
  }

  function locate(id) {
    const dir = canonicalDir(id)
    if (!isArchiveFolder(dir)) return dir
    const identity = readJson(join(dir, 'identity.json'))
    const meta = readJson(join(dir, 'meta.json'))
    if (identity?.sessionId === id && (!meta || meta.sessionId === id)) return dir
    if (!identity && !meta && readdirSync(dir).every((name) => name.startsWith('identity.json.tmp-'))) return dir
    throw new Error('Archive ownership could not be verified for this session')
  }

  function prepareDirectory(id) {
    const dir = locate(id)
    if (!readJson(join(dir, 'identity.json'))) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      atomicWrite(join(dir, 'identity.json'), JSON.stringify({ version: 1, sessionId: id }))
    }
    return dir
  }

  function directory(id) { return locate(idOf(id)) }

  function freshState(id, dir) {
    return {
      v: 2, sessionId: id, dir, cwd: '', commitId: null, createdAt: Date.now(), lastSeq: -1, events: 0,
      compressions: 0, legacyCompressions: 0, checkpoints: 0, lastCompressionAt: 0,
      gap: false, gateEpoch: '', truncated: false, firstGoal: '', users: [], assistant: [],
      tools: [], calls: [], recentIds: [], sourceCursors: [], compressionIds: [], factsBytes: 0,
      journalBytes: 0, journalPart: 0, profile: null, memoryHash: '', profileHash: '', profileThroughSeq: -1,
      drift: { pending: false, score: 0, coverage: 0, lowStreak: 0, askedAt: 0, newTerms: [], cooldownUntil: 0 },
    }
  }

  function loadState(id, dir) {
    const meta = readJson(join(dir, 'meta.json'))
    if (!meta) return freshState(id, dir)
    if (meta.sessionId !== id) throw new Error('Archive metadata belongs to another session')
    if (meta.v !== 2) throw new Error('Unknown archive metadata version')
    return { ...freshState(id, dir), ...meta, dir }
  }

  function factsFor(st, latest = null) {
    const cached = sessions.get(st.sessionId)
    if (cached?.commitId && cached.commitId === st.commitId) {
      return latest ? [...cached.facts.slice(-(FACT_KEEP - 1)), latest] : cached.facts
    }
    const raw = readFactTail(join(st.dir, 'facts.jsonl'), st.factsBytes, FACT_KEEP * 3400)
    let facts
    if (raw.trim().startsWith('[')) facts = JSON.parse(raw)
    else facts = raw.split('\n').filter(Boolean).map((line) => JSON.parse(line))
    if (latest) facts.push(latest)
    return facts.slice(-FACT_KEEP)
  }

  function sessionOutput(st, gate) {
    return {
      enabled: gate.enabled,
      compressions: st.compressions,
      legacyCompressions: st.legacyCompressions,
      checkpoints: st.checkpoints,
      threshold: config.profileThreshold,
      profileVersion: st.profile?.version || 0,
      topic: st.profile?.topic || '',
      summary: st.profile?.summary || '',
      keywords: (st.profile?.keywords || []).slice(0, 6).map((item) => item.term),
      pending: st.drift.pending,
      driftScore: st.drift.coverage || st.drift.score || 0,
      lowStreak: st.drift.lowStreak,
      newTerms: st.drift.newTerms,
      memoryChars: st.memoryChars || 0,
      folder: st.dir,
      journalBytes: st.journalBytes,
      profileReady: Boolean(st.profile),
      lastCompressionAt: st.lastCompressionAt,
      gap: st.gap || gate.interrupted,
      lastSeq: st.lastSeq,
      events: st.events,
    }
  }

  function stateById(value) {
    const id = idOf(value)
    const disk = diskConfig()
    return sessionOutput(loadState(id, locate(id)), gateFor(id, disk))
  }

  function writeGate(id, value) {
    return withArchiveLock(rootDir, () => {
      const disk = diskConfig()
      const previous = gateFor(id, disk)
      const enabled = value === undefined ? !previous.enabled : value
      if (enabled === previous.enabled && Object.hasOwn(disk.sessions, id)) return enabled
      disk.sessions[id] = {
        enabled,
        enabledAt: enabled ? Date.now() : previous.enabledAt,
        epoch: randomUUID(),
        interrupted: previous.interrupted || (previous.enabled && !enabled),
      }
      // An old global "enabled" setting cannot grant a session-specific opt-in.
      delete disk.enabled
      writeConfig(cfgPath, disk)
      return enabled
    })
  }

  function setEnabled(value, enabled) {
    if (typeof enabled !== 'boolean') throw new Error('Archive enabled must be a boolean')
    return writeGate(idOf(value), enabled)
  }

  function toggle(value) { return writeGate(idOf(value)) }
  function isEnabled(value) { return getSessionGate(value).enabled }

  function archiveUpdate(st, appends, mirrors = {}) {
    const baseCommitId = st.commitId
    st.commitId = randomUUID()
    const { dir, ...snapshot } = st
    snapshot.updatedAt = Date.now()
    commit(dir, st.sessionId, {
      baseCommitId, meta: snapshot, appends, profile: mirrors.profile, memory: mirrors.memory,
    })
  }

  function profileUpdate(st, facts, recent = st.profile?.focusRecent === true) {
    st.profile = buildProfile({
      facts, prev: st.profile || emptyProfile(), firstGoal: st.firstGoal,
      compressions: st.compressions, focusRecent: recent,
    })
    st.profile.focusRecent = recent
    st.profileThroughSeq = st.lastSeq
    const memory = buildMemory(st.profile, facts, { maxChars: config.maxMemoryChars, folder: st.dir })
    st.memoryHash = digestId(memory)
    st.profileHash = digestId(JSON.stringify(st.profile))
    st.memoryChars = memory.length
    return { profile: st.profile, memory }
  }

  function noteDrift(st, text) {
    if (!st.profile || st.compressions < config.profileThreshold || Date.now() < st.drift.cooldownUntil) return
    if (cleanText(text).length < 12 || terms(text, 20).length < 3) return
    const drift = driftOf(st.profile, text, config.driftThreshold)
    if (!drift) return
    st.drift.score = Math.round(drift.score * 1000) / 1000
    st.drift.coverage = Math.round(drift.coverage * 1000) / 1000
    st.drift.newTerms = drift.newTerms
    st.drift.lowStreak = drift.low ? st.drift.lowStreak + 1 : 0
    if (st.drift.lowStreak >= config.driftStreak && !st.drift.pending) {
      st.drift.pending = true
      st.drift.askedAt = Date.now()
    }
  }

  function addCompression(st, ids) {
    if (ids.some((entry) => st.compressionIds.includes(entry))) return false
    for (const entry of ids) pushBounded(st.compressionIds, entry, RECENT_SOURCE_IDS)
    st.compressions += 1
    st.lastCompressionAt = Date.now()
    return true
  }

  function collect(st, ev) {
    const { type, data } = ev
    const seq = st.lastSeq
    const time = stamp(ev.time)
    const source = String(ev.source || 'local')
    const header = '\n## ' + time + ' · ' + type + ' · #' + seq + '\n\n'
    let body = ''
    let fact = null
    let success = false
    if (type === 'user/message' || type === 'assistant/message') {
      const role = type === 'user/message' ? 'user' : 'assistant'
      body = messageText(data) || '（未保存的非文本内容）'
      const excerpt = isBoilerplate(body) ? '' : contextExcerpt(body)
      if (excerpt) {
        const list = role === 'user' ? st.users : st.assistant
        pushBounded(list, { seq, text: clip(excerpt, 500) }, role === 'user' ? USER_KEEP : ASSISTANT_KEEP)
        fact = { role, kind: 'message', text: clip(excerpt, 500) }
        if (role === 'user') {
          if (!st.firstGoal) st.firstGoal = clip(firstSentence(excerpt) || excerpt, 90)
          noteDrift(st, excerpt)
        }
      }
    } else if (type === 'tool/call' || type === 'tool/result') {
      const id = String(data?.callId || data?.message?.toolCallId || data?.message?.source?.callId || '')
      const key = JSON.stringify([source, id])
      const index = id ? st.calls.findIndex((call) => call.key === key) : -1
      const call = index >= 0 ? st.calls[index] : null
      const name = redact(String(call?.name || data?.name || '?'))
      if (type === 'tool/call') {
        if (id && !call) pushBounded(st.calls, { key, name }, PENDING_MAX)
        const args = data?.arguments
        body = name + '\n' + redact(typeof args === 'string' ? args : JSON.stringify(args ?? {}))
        pushBounded(st.tools, { seq, name }, TOOL_KEEP)
      } else {
        const errored = Boolean(data?.error || data?.message?.error) || data?.isError === true || data?.message?.isError === true ||
          ['error', 'failed', 'cancelled', 'canceled'].includes(data?.status)
        if (index >= 0) st.calls.splice(index, 1)
        const ids = id ? [key] : []
        if (data?.compactionId) ids.push(JSON.stringify([source, String(data.compactionId)]))
        if (call && isCompressTool(name) && !errored) success = addCompression(st, ids)
        body = name + ' · ' + (errored ? 'error' : 'ok') + '\n' + messageText(data)
      }
    } else if (type === 'compaction/end') {
      const ids = [data?.compactionId, data?.callId].filter(Boolean).map((token) => JSON.stringify([source, String(token)]))
      success = !data?.error && data?.isError !== true && data?.success !== false &&
        !['error', 'failed', 'cancelled', 'canceled'].includes(data?.status) && addCompression(st, ids)
      body = success ? '已确认上下文压缩 #' + st.compressions : '压缩结束事件未产生新的成功计数'
    } else if (type === 'compaction/summary') {
      body = '压缩过程信息\n' + redact(String(data?.summary || ''))
    } else if (type === 'checkpoint') {
      st.checkpoints += 1
      body = '手工检查点 #' + st.checkpoints + '\n' + redact(String(data?.summary || ''))
    }
    if (success && type === 'tool/result') body += '\n已确认上下文压缩 #' + st.compressions
    if (fact) fact = { ...fact, seq, time: Number(ev.time) || Date.now() }
    return { journal: header + body + '\n', fact, success }
  }

  const supported = new Set([
    'user/message', 'assistant/message', 'tool/call', 'tool/result',
    'compaction/end', 'compaction/summary', 'checkpoint',
  ])

  function result(st, gate, recorded, reason) {
    return { ...sessionOutput(st, gate), accepted: recorded, recorded, reason }
  }

  function ingest(value, ev, cwd = '') {
    const id = idOf(value)
    const readOnly = (gate, reason) => result(loadState(id, locate(id)), gate, false, reason)
    const gate = getSessionGate(id)
    if (!gate.enabled) return readOnly(gate, 'disabled')
    if (!supported.has(ev?.type)) return readOnly(gate, 'unsupported')
    return withArchiveLock(rootDir, () => {
      const disk = diskConfig()
      const live = gateFor(id, disk)
      const before = () => loadState(id, locate(id))
      if (!live.enabled) return result(before(), live, false, 'disabled')
      if (gate.epoch !== live.epoch || (ev.epoch !== undefined && ev.epoch !== live.epoch)) {
        return result(before(), live, false, 'session-changed')
      }
      const time = Number(ev.time)
      if (Number.isFinite(time) && time > 0 && time < live.enabledAt) {
        return result(before(), live, false, 'before-enable')
      }
      const dir = prepareDirectory(id)
      recover(dir, id)
      const st = loadState(id, dir)
      const source = String(ev.source || 'local')
      const sourceSeq = ev.seq
      const sequence = Number.isSafeInteger(sourceSeq) && sourceSeq >= 0
      const cursor = sequence ? st.sourceCursors.find((item) => item.source === source) : null
      const sourceId = typeof ev.sourceEventId === 'string' && ev.sourceEventId ? digestId(JSON.stringify([source, ev.sourceEventId])) : ''
      if ((cursor && sourceSeq <= cursor.seq) || (sourceId && st.recentIds.includes(sourceId))) {
        return result(st, live, false, 'duplicate')
      }
      if (sequence) {
        if (cursor) cursor.seq = sourceSeq
        else pushBounded(st.sourceCursors, { source, seq: sourceSeq }, 32)
      }
      if (sourceId) pushBounded(st.recentIds, sourceId, RECENT_SOURCE_IDS)
      if (st.gateEpoch && st.gateEpoch !== live.epoch) st.calls.length = 0
      st.gateEpoch = live.epoch
      st.gap ||= live.interrupted
      st.cwd ||= redact(String(cwd))
      st.lastSeq += 1
      st.events += 1
      const { journal, fact, success } = collect(st, ev)
      const journalWrite = prepareJournal(dir, journal, Math.max(1, Number(config.journalMaxBytes) || DEFAULT_CONFIG.journalMaxBytes), st.journalPart)
      st.journalPart = journalWrite.part
      st.journalBytes = journalWrite.offset + Buffer.byteLength(journalWrite.text)
      const appends = [journalWrite]
      const shouldProfile = success && st.compressions >= config.profileThreshold &&
        (!st.profile || st.compressions === config.profileThreshold || st.compressions % (Number(config.evolveEvery) || 5) === 0)
      let facts = null
      let mirrors
      // Read the committed facts before adding the staged fact bytes.
      if (shouldProfile || fact) facts = factsFor(st, fact)
      if (shouldProfile) mirrors = profileUpdate(st, facts)
      if (fact) {
        const text = JSON.stringify(fact) + '\n'
        appends.push({ file: 'facts.jsonl', offset: st.factsBytes, text })
        st.factsBytes += Buffer.byteLength(text)
      }
      const baseCommitId = st.commitId
      archiveUpdate(st, appends, mirrors)
      if (facts) sessions.set(id, { commitId: st.commitId, facts })
      else {
        const cached = sessions.get(id)
        if (cached && cached.commitId === baseCommitId) cached.commitId = st.commitId
      }
      return result(st, live, true, 'recorded')
    })
  }

  function onEvent(session, ev) {
    const id = typeof session === 'string' ? session : session?.id
    if (!id || !ev) return null
    return ingest(id, { ...ev, source: ev.source || 'dsh' }, session?.header?.cwd)
  }

  function historicalLine(entry, role) {
    const value = contextExcerpt(entry?.text || '')
    return value ? '- #' + entry.seq + '（' + role + '，历史摘录）' + quoteExcerpt(value, 220) : ''
  }

  function digest(st) {
    const heading = '【上下文存档 · 历史参考】\n目录 ' + st.dir
    const lines = [heading]
    if (st.drift.pending) {
      lines.push('主题偏移待确认。存档画像可由用户选择更新或保留。')
    }
    const memoryPath = join(st.dir, 'memory.md')
    const pending = existsSync(join(st.dir, '.pending.json'))
    const editedMemory = pending ? '' : readText(memoryPath)
    const isLegacyAutoMemory = !st.memoryHash && editedMemory.startsWith('【自动上下文存档')
    const memoryEdited = editedMemory && !isLegacyAutoMemory && digestId(editedMemory) !== st.memoryHash
    if (memoryEdited) lines.push('手工编辑的历史参考摘录 ' + quoteExcerpt(editedMemory, 1000))
    if (st.profile) {
      let profile = st.profile
      const raw = pending ? '' : readText(join(st.dir, 'profile.json'))
      if (raw && st.profileHash && digestId(raw) !== st.profileHash) {
        const edited = JSON.parse(raw)
        if (edited?.v === 1) profile = edited
      }
      lines.push(buildMemory(profile, [], { maxChars: Math.max(400, config.maxMemoryChars - 950), folder: st.dir }))
    } else {
      lines.push('已确认压缩 ' + st.compressions + ' 次；记录手工检查点 ' + st.checkpoints + ' 次。')
      const goal = contextExcerpt(st.firstGoal)
      if (goal) lines.push('归档中首条目标摘录 ' + quoteExcerpt(goal, 120))
    }
    const recentUsers = st.users.filter((item) => item.seq > st.profileThroughSeq).slice(-4).reverse()
    const recentAssistant = st.assistant.filter((item) => item.seq > st.profileThroughSeq).slice(-2).reverse()
    const recent = [
      ...recentUsers.map((entry) => historicalLine(entry, '用户')),
      ...recentAssistant.map((entry) => historicalLine(entry, '助手')),
    ].filter(Boolean)
    // Put recent evidence before the larger profile so the cap cannot hide it.
    if (recent.length) lines.splice(1, 0, '最近消息历史摘录\n' + recent.join('\n'))
    return clip(lines.join('\n\n'), config.maxMemoryChars)
  }

  function textFor(agent, opts = {}) {
    const id = agent?.session?.id
    if (!id) return ''
    const disk = diskConfig()
    if (!gateFor(id, disk).enabled) return ''
    const st = loadState(id, locate(id))
    if (!st.events || (!opts.allowInitial && !st.profile && !st.compressions)) return ''
    return digest(st)
  }

  function stateFor(agent) {
    const id = agent?.session?.id
    if (!id) return null
    const disk = diskConfig()
    const st = loadState(id, locate(id))
    return { st, panel: sessionOutput(st, gateFor(id, disk)) }
  }

  function updateProfile(value, driftAction) {
    const id = idOf(value)
    if (driftAction && !['keep', 'update'].includes(driftAction)) throw new Error('Invalid topic drift action')
    if (!isEnabled(id)) return stateById(id)
    return withArchiveLock(rootDir, () => {
      const disk = diskConfig()
      const gate = gateFor(id, disk)
      const stBefore = loadState(id, locate(id))
      if (!gate.enabled || !stBefore.events || (driftAction && !stBefore.drift.pending)) return sessionOutput(stBefore, gate)
      const dir = prepareDirectory(id)
      recover(dir, id)
      const st = loadState(id, dir)
      if (driftAction && !st.drift.pending) return sessionOutput(st, gate)
      if (driftAction) {
        st.drift.pending = false
        st.drift.askedAt = 0
        st.drift.lowStreak = 0
        st.drift.cooldownUntil = driftAction === 'keep' ? Date.now() + 6 * 3600_000 : 0
      }
      const facts = factsFor(st)
      const mirrors = driftAction === 'keep' ? {} : profileUpdate(st, facts, driftAction === 'update' || st.profile?.focusRecent === true)
      const appends = []
      if (driftAction) {
        const journal = '\n## ' + stamp() + ' · 用户确认处理主题偏移：' + driftAction + '\n'
        const op = prepareJournal(dir, journal, Number(config.journalMaxBytes) || DEFAULT_CONFIG.journalMaxBytes, st.journalPart)
        st.journalPart = op.part
        st.journalBytes = op.offset + Buffer.byteLength(journal)
        appends.push(op)
      }
      archiveUpdate(st, appends, mirrors)
      sessions.set(id, { commitId: st.commitId, facts })
      return sessionOutput(st, gate)
    })
  }

  function rebuildById(id) { return updateProfile(id) }
  function driftById(id, action) { return updateProfile(id, action) }
  function refreshById(id) { return stateById(id) }

  function listSessions() {
    if (!isArchiveFolder(rootDir)) return []
    return readdirSync(rootDir).filter((name) => /^s-[0-9a-f]{64}$/.test(name)).flatMap((name) => {
      const identity = readJson(join(rootDir, name, 'identity.json'))
      return identity?.sessionId && canonicalDir(identity.sessionId) === join(rootDir, name) ? [identity.sessionId] : []
    }).slice(0, 100)
  }

  return {
    root: rootDir, config,
    get sessionCount() { return sessions.size },
    getSessionGate, isEnabled, setEnabled, toggle, ingest, onEvent, textFor, stateFor, stateById,
    rebuildById, driftById, refreshById,
    rebuild: (session) => session?.id ? rebuildById(session.id) : null,
    driftAction: (session, action) => session?.id ? driftById(session.id, action) : null,
    refresh: (session) => session?.id ? refreshById(session.id) : null,
    directory, listSessions,
  }
}
