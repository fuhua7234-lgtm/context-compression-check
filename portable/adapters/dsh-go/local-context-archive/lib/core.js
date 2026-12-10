// Session archive for host hooks, CLI, and MCP. Reads never initialize archives.
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { clip, cleanText, contextExcerpt, firstSentence, isBoilerplate, quoteExcerpt, redact, sentences, terms } from './text.js'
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
const RULE_COUNT_MAX = 24
const RULE_TEXT_MAX = 1200
const TOPIC_GENERIC_TERMS = new Set([
  '目标', '继续', '开始', '主题', '方案', '计划', '任务', '讨论', '记录', '流程', '主题切换',
  'goal', 'continue', 'topic', 'plan', 'task', 'discussion', 'record',
])
const TOPIC_NOTICE = '【本会话主题待确认】检测到近几条讨论可能已经切换主题。请由用户选择「换成新主题」或「继续原主题」。确认前沿用当前主主题。'
const RULE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/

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

function ruleIdOf(value) {
  if (typeof value !== 'string' || !RULE_ID_PATTERN.test(value)) {
    throw new Error('Rule ID must be 1 to 64 ASCII letters, numbers, dots, underscores or hyphens and start with a letter or number')
  }
  return value
}

function ruleTextOf(value) {
  const text = typeof value === 'string' ? value.replace(/\r\n?/g, '\n') : ''
  if (!text.trim() || text.length > RULE_TEXT_MAX || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(text) ||
      Buffer.from(text).toString('utf8') !== text) {
    throw new Error('Rule text must be nonempty plain text with at most ' + RULE_TEXT_MAX + ' UTF-16 code units')
  }
  return text
}

function storedEntries(entries, allowHard = false) {
  if (!Array.isArray(entries)) return []
  return entries.filter((entry) => typeof entry?.id === 'string' && typeof entry.text === 'string')
    .map(({ id, text, hard }) => allowHard && hard === true ? { id, text, hard: true } : { id, text })
}

function formatRules(rules) {
  if (!rules.length) return ''
  const header = '# 本会话长期规则\n由用户明确保存，只在本会话适用。当前用户指示可以更新这些规则。'
  const hardGuide = rules.some(({ hard }) => hard === true)
    ? '\n适用的每轮交付前，逐项核对标为「硬性」的规则。发现不符合时先修正，无法满足时明确说明。'
    : ''
  return header + hardGuide + '\n\n' + rules.map(({ id, text, hard }) =>
    '[' + id + ']' + (hard === true ? '【硬性】' : '') + '\n' + text).join('\n\n')
}

function stamp(value) {
  const date = new Date(Number(value) || Date.now())
  return Number.isFinite(date.valueOf()) ? date.toISOString() : new Date().toISOString()
}

function pushBounded(list, item, cap) {
  list.push(item)
  if (list.length > cap) list.splice(0, list.length - cap)
}

function rawMessageText(data, includeNonText = true) {
  const value = data?.message?.content ?? data?.content ?? data?.text
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value.map((part) => {
    if (typeof part === 'string') return part
    if (part?.type === 'text') return part.text ?? ''
    return includeNonText && part?.type ? '（未保存的非文本内容：' + part.type + '）' : ''
  }).filter(Boolean).join('\n')
}

function messageText(data, includeNonText = true) {
  return redact(rawMessageText(data, includeNonText))
}

function normalizedConsentText(text) {
  return typeof text === 'string' ? text.replace(/\r\n?/g, '\n') : ''
}

function consentFingerprint(id, text) {
  return digestId(id + '\0' + normalizedConsentText(text))
}

function sourceAddress(ev) {
  const label = String(ev.source || 'local')
  const source = RULE_ID_PATTERN.test(label) ? label : 'source-' + digestId(label)
  const seq = Number.isSafeInteger(ev.seq) && ev.seq >= 0 ? ev.seq : null
  const eventHash = typeof ev.sourceEventId === 'string' && ev.sourceEventId
    ? digestId(JSON.stringify([source, ev.sourceEventId])) : ''
  return { source, seq, eventHash }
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
      gap: false, gateEpoch: '', truncated: false, firstGoal: '', firstGoalSeq: null, users: [], assistant: [],
      primaryTopicStartSeq: null, primaryTopicGoal: '', primaryTopicExcluded: [], topicScopeTracking: true,
      tools: [], calls: [], recentIds: [], sourceCursors: [], compressionIds: [], factsBytes: 0,
      journalBytes: 0, journalPart: 0, recordsBytes: 0, recordsStartSeq: null, rules: [], rulesRevision: 0, notes: [],
      topicWrite: null, topicSkipEpoch: '',
      profile: null, memoryHash: '', profileHash: '', profileThroughSeq: -1, manualMemoryExcerpt: '',
      snapshotExcerpts: { users: [], assistant: [] },
      drift: {
        pending: false, score: 0, coverage: 0, lowStreak: 0, askedAt: 0, newTerms: [], cooldownUntil: 0,
        candidateStartSeq: null, candidateGoal: '', candidateTerms: [], candidateExcluded: [],
      },
    }
  }

  function loadState(id, dir) {
    const meta = readJson(join(dir, 'meta.json'))
    if (!meta) return freshState(id, dir)
    if (meta.sessionId !== id) throw new Error('Archive metadata belongs to another session')
    if (meta.v !== 2) throw new Error('Unknown archive metadata version')
    const defaults = freshState(id, dir)
    const st = { ...defaults, ...meta, dir, drift: { ...defaults.drift, ...meta.drift } }
    st.rules = storedEntries(st.rules, true)
    if (!Number.isSafeInteger(st.rulesRevision) || st.rulesRevision < 0) st.rulesRevision = 0
    st.notes = storedEntries(st.notes)
    if (st.profile && !Number.isSafeInteger(st.primaryTopicStartSeq)) {
      if (st.profile.focusRecent === true) {
        // Old versions kept the selected label but did not record its start.
        // Scope conservatively to the earliest retained message with that label.
        const own = st.users.find((item) => topicGoalOf(item.text) === st.profile.topic)
        st.primaryTopicStartSeq = own?.seq ?? Math.max(0, st.profileThroughSeq)
        st.primaryTopicGoal = st.profile.topic || ''
      } else {
        st.primaryTopicStartSeq = st.firstGoalSeq ?? 0
        st.primaryTopicGoal = st.firstGoal || st.profile.topic || ''
      }
    }
    if (st.drift.pending && !Number.isSafeInteger(st.drift.candidateStartSeq)) inferOldCandidate(st)
    // Older archives held the whole tail from the outstanding candidate start.
    if (!meta.topicScopeTracking && Number.isSafeInteger(st.drift.candidateStartSeq)) {
      pushBounded(st.primaryTopicExcluded, { start: st.drift.candidateStartSeq, end: null }, FACT_KEEP)
    }
    return st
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
      topicWritePending: visibleTopicWrite(st, gate),
      primaryTopicStartSeq: st.primaryTopicStartSeq,
      candidateTopicStartSeq: st.drift.pending ? st.drift.candidateStartSeq : null,
      pendingTopic: st.drift.pending ? st.drift.candidateGoal : '',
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
      writeRules: mirrors.writeRules, writeNotes: mirrors.writeNotes,
    })
  }

  function withRules(rules, history, notice = '') {
    const priority = [formatRules(rules), notice].filter(Boolean).join('\n\n')
    if (!priority) return clip(history, config.maxMemoryChars)
    const remaining = config.maxMemoryChars - priority.length - 2
    return history && remaining > 0 ? priority + '\n\n' + clip(history, remaining) : priority
  }

  function recordSavedMemory(st, memory) {
    st.memoryHash = digestId(memory)
    st.memoryChars = memory.length
    return memory
  }

  function topicGoalOf(text) {
    const excerpt = contextExcerpt(text)
    const goal = sentences(excerpt).find((sentence) => terms(sentence, 2).length >= 2)
    return clip(goal || firstSentence(excerpt) || excerpt, 90)
  }

  function inPrimaryTopic(st, item) {
    if (item.seq < (st.primaryTopicStartSeq ?? 0)) return false
    return !st.primaryTopicExcluded.some(({ start, end }) => item.seq >= start && (end === null || item.seq <= end))
  }

  function recentPrimaryExcerpts(st, afterSeq = -1) {
    const recent = (items, count) => items.filter((item) => item.seq > afterSeq && inPrimaryTopic(st, item))
      .slice(-count).reverse()
    return { users: recent(st.users, 4), assistant: recent(st.assistant, 2) }
  }

  function profileUpdate(st, facts, resetTopic = false) {
    if (!Number.isSafeInteger(st.primaryTopicStartSeq)) {
      const firstUser = facts.find((fact) => fact.role === 'user')
      st.primaryTopicStartSeq = st.firstGoalSeq ?? (st.firstGoal ? 0 : firstUser?.seq ?? 0)
      st.primaryTopicGoal = st.firstGoal || topicGoalOf(firstUser?.text || '')
    }
    const scopedFacts = facts.filter((fact) => inPrimaryTopic(st, fact))
    st.profile = buildProfile({
      facts: scopedFacts, prev: st.profile || emptyProfile(), compressions: st.compressions,
      primaryTopicStartSeq: st.primaryTopicStartSeq, primaryTopicGoal: st.primaryTopicGoal, resetTopic,
    })
    st.profileThroughSeq = st.lastSeq
    st.manualMemoryExcerpt = ''
    const history = buildMemory(st.profile, scopedFacts, { maxChars: config.maxMemoryChars, folder: st.dir })
    const memory = recordSavedMemory(st, withRules(st.rules, history))
    st.profileHash = digestId(JSON.stringify(st.profile))
    return { profile: st.profile, memory }
  }

  function driftSignal(st, text) {
    if (!st.profile || cleanText(text).length < 12 || terms(text, 20).length < 3) return null
    return driftOf(st.profile, text, config.driftThreshold)
  }

  function candidateWords(st, text) {
    const primaryWords = new Set((st.profile?.keywords || []).map((keyword) => keyword.term))
    return terms(text, 32).map((keyword) => keyword.term)
      .filter((term) => !primaryWords.has(term) && !TOPIC_GENERIC_TERMS.has(term))
  }

  function mergeCandidateWords(before, next) {
    return [...new Set([...before, ...next])].slice(0, 32)
  }

  function beginCandidate(st, seq, text, words = candidateWords(st, text)) {
    st.drift.candidateStartSeq = seq
    st.drift.candidateGoal = topicGoalOf(text)
    st.drift.candidateTerms = words
  }

  function trackTopicExclusion(ranges, seq, excluded) {
    const previous = ranges.at(-1)
    if (excluded && previous?.end !== null) pushBounded(ranges, { start: seq, end: null }, FACT_KEEP)
    if (!excluded && previous?.end === null) previous.end = seq - 1
  }

  function inferOldCandidate(st) {
    if (!st.profile) return
    const candidates = factsFor(st).filter((fact) => fact.role === 'user' &&
      fact.seq > (st.primaryTopicStartSeq ?? -1) && (!st.drift.askedAt || fact.time <= st.drift.askedAt))
    let candidate = null
    let words = []
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const fact = candidates[i]
      const signal = driftSignal(st, fact.text)
      if (!signal) continue
      if (!signal.low) break
      const next = candidateWords(st, fact.text)
      if (candidate && !next.some((term) => words.includes(term))) break
      candidate = fact
      words = mergeCandidateWords(words, next)
    }
    if (candidate) beginCandidate(st, candidate.seq, candidate.text, words)
  }

  function noteDrift(st, text) {
    const drift = driftSignal(st, text)
    if (!drift || st.compressions < config.profileThreshold) return
    // Only main-topic switch reminders cool down. Keep filtering the summary.
    trackTopicExclusion(st.primaryTopicExcluded, st.lastSeq, drift.low)
    if (Date.now() < st.drift.cooldownUntil) return
    st.drift.score = Math.round(drift.score * 1000) / 1000
    st.drift.coverage = Math.round(drift.coverage * 1000) / 1000
    st.drift.newTerms = drift.newTerms
    if (st.drift.pending) {
      if (st.drift.candidateStartSeq === null) {
        if (drift.low) beginCandidate(st, st.lastSeq, text)
        return
      }
      const words = candidateWords(st, text)
      const belongsToCandidate = drift.low && words.some((term) => st.drift.candidateTerms.includes(term))
      trackTopicExclusion(st.drift.candidateExcluded, st.lastSeq, !belongsToCandidate)
      if (belongsToCandidate) st.drift.candidateTerms = mergeCandidateWords(st.drift.candidateTerms, words)
      return
    }
    if (!drift.low) {
      st.drift.lowStreak = 0
      st.drift.candidateStartSeq = null
      st.drift.candidateGoal = ''
      st.drift.candidateTerms = []
      return
    }
    const words = candidateWords(st, text)
    if (st.drift.candidateStartSeq === null || !words.some((term) => st.drift.candidateTerms.includes(term))) {
      beginCandidate(st, st.lastSeq, text, words)
      st.drift.lowStreak = 1
    } else {
      st.drift.candidateTerms = mergeCandidateWords(st.drift.candidateTerms, words)
      st.drift.lowStreak += 1
    }
    if (st.drift.lowStreak >= config.driftStreak) {
      st.drift.pending = true
      st.drift.askedAt = Date.now()
    }
  }

  function compressionIdentity(source, id) {
    const legacy = JSON.stringify([source, String(id)])
    return { key: 'h:' + digestId(legacy), legacy }
  }

  function addCompression(st, ids) {
    if (ids.some(({ key, legacy }) => st.compressionIds.includes(key) || st.compressionIds.includes(legacy))) return false
    for (const { key } of ids) pushBounded(st.compressionIds, key, RECENT_SOURCE_IDS)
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
    const record = { seq, role: 'system', text: '', time: Date.parse(time), type, source }
    let body = ''
    let fact = null
    let success = false
    if (type === 'user/message' || type === 'assistant/message') {
      const role = type === 'user/message' ? 'user' : 'assistant'
      record.role = role
      record.text = messageText(data, false)
      body = messageText(data) || '（未保存的非文本内容）'
      const excerpt = isBoilerplate(body) ? '' : contextExcerpt(body)
      if (excerpt) {
        const list = role === 'user' ? st.users : st.assistant
        pushBounded(list, { seq, text: clip(excerpt, 500) }, role === 'user' ? USER_KEEP : ASSISTANT_KEEP)
        fact = { role, kind: 'message', text: clip(excerpt, 500) }
        if (role === 'user') {
          if (!st.firstGoal) {
            st.firstGoal = topicGoalOf(excerpt)
            st.firstGoalSeq = seq
          }
          noteDrift(st, excerpt)
        }
      }
    } else if (type === 'tool/call' || type === 'tool/result') {
      record.role = 'tool'
      const id = String(data?.callId || data?.message?.toolCallId || data?.message?.source?.callId || '')
      const identity = compressionIdentity(source, id)
      const index = id ? st.calls.findIndex((call) => call.key === identity.key || call.key === identity.legacy) : -1
      const call = index >= 0 ? st.calls[index] : null
      const name = redact(String(call?.name || data?.name || '?'))
      if (type === 'tool/call') {
        if (id && !call) pushBounded(st.calls, { key: identity.key, name }, PENDING_MAX)
        const args = data?.arguments
        body = name + '\n' + redact(typeof args === 'string' ? args : JSON.stringify(args ?? {}))
        record.text = body
        pushBounded(st.tools, { seq, name }, TOOL_KEEP)
      } else {
        const errored = Boolean(data?.error || data?.message?.error) || data?.isError === true || data?.message?.isError === true ||
          ['error', 'failed', 'cancelled', 'canceled'].includes(data?.status)
        if (index >= 0) st.calls.splice(index, 1)
        const ids = id ? [identity] : []
        if (data?.compactionId) ids.push(compressionIdentity(source, data.compactionId))
        if (call && isCompressTool(name) && !errored) success = addCompression(st, ids)
        record.text = messageText(data, false)
        body = name + ' · ' + (errored ? 'error' : 'ok') + '\n' + messageText(data)
      }
    } else if (type === 'compaction/end') {
      const ids = [data?.compactionId, data?.callId].filter(Boolean).map((token) => compressionIdentity(source, token))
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
    return { journal: header + body + '\n', fact, success, record }
  }

  const supported = new Set([
    'user/message', 'assistant/message', 'tool/call', 'tool/result',
    'compaction/end', 'compaction/summary', 'checkpoint',
  ])

  function result(st, gate, recorded, reason) {
    return { ...sessionOutput(st, gate), accepted: recorded, recorded, reason }
  }

  function currentTopicWrite(st, gate) {
    return gate.enabled && st.topicWrite?.epoch === gate.epoch ? st.topicWrite : null
  }

  function visibleTopicWrite(st, gate) {
    const pending = currentTopicWrite(st, gate)
    return pending ? { id: pending.id } : null
  }

  function topicWritePendingFor(value) {
    const id = idOf(value)
    const gate = getSessionGate(id)
    return gate.enabled ? visibleTopicWrite(loadState(id, locate(id)), gate) : null
  }

  function sourceWasSeen(st, address) {
    const cursor = address.seq === null ? null : st.sourceCursors.find((item) => item.source === address.source)
    return Boolean((cursor && address.seq <= cursor.seq) || (address.eventHash && st.recentIds.includes(address.eventHash)))
  }

  function markSource(st, address) {
    if (address.seq !== null) {
      const cursor = st.sourceCursors.find((item) => item.source === address.source)
      if (cursor) cursor.seq = Math.max(cursor.seq, address.seq)
      else pushBounded(st.sourceCursors, { source: address.source, seq: address.seq }, 32)
    }
    if (address.eventHash) pushBounded(st.recentIds, address.eventHash, RECENT_SOURCE_IDS)
  }

  function maskedCompaction(st, ev, source) {
    const data = ev.data
    const boundedId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : ''
    const time = ev.time
    if (ev.type === 'compaction/end') {
      return { type: ev.type, time, data: {
        compactionId: boundedId(data?.compactionId), callId: boundedId(data?.callId),
        isError: Boolean(data?.error || data?.isError || data?.success === false ||
          ['error', 'failed', 'cancelled', 'canceled'].includes(data?.status)),
      } }
    }
    const callId = boundedId(data?.callId || data?.message?.toolCallId || data?.message?.source?.callId)
    if (!callId) return null
    if (ev.type === 'tool/call' && isCompressTool(data?.name)) {
      return { type: ev.type, time, data: { callId, name: 'compress' } }
    }
    const identity = compressionIdentity(source, callId)
    if (ev.type === 'tool/result' && st.calls.some((call) =>
      (call.key === identity.key || call.key === identity.legacy) && isCompressTool(call.name))) {
      return { type: ev.type, time, data: {
        callId, compactionId: boundedId(data?.compactionId),
        isError: Boolean(data?.error || data?.isError || data?.message?.error || data?.message?.isError ||
          ['error', 'failed', 'cancelled', 'canceled'].includes(data?.status)),
      } }
    }
    return null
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
      const address = sourceAddress(ev)
      const pending = currentTopicWrite(st, live)
      const skippedTail = st.topicSkipEpoch && st.topicSkipEpoch === live.epoch && ev.type !== 'user/message'
      if (pending || skippedTail) {
        const safe = maskedCompaction(st, ev, address.source)
        if (safe && !sourceWasSeen(st, address)) return appendEvent(st, live, safe, address)
        return result(st, live, false, safe ? 'duplicate' : pending ? 'topic-write-pending' : 'topic-write-skipped-turn')
      }
      if (sourceWasSeen(st, address)) return result(st, live, false, 'duplicate')
      if (ev.type === 'user/message') {
        const raw = rawMessageText(ev.data, false)
        const excerpt = contextExcerpt(redact(raw))
        if (!isBoilerplate(excerpt) && st.compressions >= config.profileThreshold && driftSignal(st, excerpt)?.low) {
          const requestId = randomUUID()
          st.topicWrite = {
            id: requestId, epoch: live.epoch, fingerprint: consentFingerprint(requestId, raw),
            time: Date.parse(stamp(ev.time)), address,
          }
          st.topicSkipEpoch = ''
          archiveUpdate(st, [])
          return result(st, live, false, 'topic-write-pending')
        }
      }
      st.topicWrite = null
      st.topicSkipEpoch = ''
      return appendEvent(st, live, ev, address, cwd)
    })
  }

  // Only this closure is shared by the normal writer and the explicit,
  // fingerprint-checked consent writer. Event data cannot select the path.
  function appendEvent(st, live, ev, address, cwd = '') {
    markSource(st, address)
    ev = { ...ev, source: address.source }
    if (st.gateEpoch && st.gateEpoch !== live.epoch) st.calls.length = 0
    st.gateEpoch = live.epoch
    st.gap ||= live.interrupted
    st.cwd ||= redact(String(cwd))
    st.lastSeq += 1
    st.events += 1
    const { journal, fact, success, record } = collect(st, ev)
    const journalWrite = prepareJournal(st.dir, journal, Math.max(1, Number(config.journalMaxBytes) || DEFAULT_CONFIG.journalMaxBytes), st.journalPart)
    st.journalPart = journalWrite.part
    st.journalBytes = journalWrite.offset + Buffer.byteLength(journalWrite.text)
    const recordText = JSON.stringify(record) + '\n'
    const appends = [journalWrite, { file: 'records.jsonl', offset: st.recordsBytes, text: recordText }]
    st.recordsBytes += Buffer.byteLength(recordText)
    st.recordsStartSeq ??= record.seq
    const shouldProfile = success && !st.drift.pending && st.compressions >= config.profileThreshold &&
      (!st.profile || st.compressions === config.profileThreshold || st.compressions % (Number(config.evolveEvery) || 5) === 0)
    let facts = null
    let mirrors
    // Read the committed facts before adding the staged fact bytes.
    if (shouldProfile || fact) facts = factsFor(st, fact)
    if (shouldProfile) mirrors = profileUpdate(st, facts)
    if (success) st.snapshotExcerpts = recentPrimaryExcerpts(st)
    if (fact) {
      const text = JSON.stringify(fact) + '\n'
      appends.push({ file: 'facts.jsonl', offset: st.factsBytes, text })
      st.factsBytes += Buffer.byteLength(text)
    }
    const baseCommitId = st.commitId
    archiveUpdate(st, appends, mirrors)
    if (facts) sessions.set(st.sessionId, { commitId: st.commitId, facts })
    else {
      const cached = sessions.get(st.sessionId)
      if (cached && cached.commitId === baseCommitId) cached.commitId = st.commitId
    }
    return result(st, live, true, 'recorded')
  }

  function resolveTopicWrite(value, requestId, action, text) {
    const id = idOf(value)
    if (!['write', 'skip'].includes(action)) throw new Error('Topic write action must be write or skip')
    if (typeof requestId !== 'string' || !requestId) throw new Error('A topic write request ID is required')
    const before = getSessionGate(id)
    const unresolved = (st, gate, reason) => ({ ...result(st, gate, false, reason), topicWriteApplied: false })
    if (!before.enabled) return unresolved(loadState(id, locate(id)), before, 'disabled')
    return withArchiveLock(rootDir, () => {
      const gate = getSessionGate(id)
      const dir = locate(id)
      if (gate.enabled && gate.epoch === before.epoch && isArchiveFolder(dir)) recover(dir, id)
      const st = loadState(id, dir)
      if (!gate.enabled || gate.epoch !== before.epoch) return unresolved(st, gate, 'session-changed')
      const pending = currentTopicWrite(st, gate)
      if (!pending || pending.id !== requestId) return unresolved(st, gate, 'topic-write-not-pending')
      if (action === 'write' && (typeof text !== 'string' || consentFingerprint(requestId, text) !== pending.fingerprint)) {
        throw new Error('The original candidate text is required and must match the pending message')
      }
      st.topicWrite = null
      if (action === 'skip') {
        markSource(st, pending.address)
        st.topicSkipEpoch = gate.epoch
        st.gap = true
        archiveUpdate(st, [])
        return { ...result(st, gate, false, 'skipped'), topicWriteApplied: true }
      }
      const recorded = appendEvent(st, gate, {
        type: 'user/message', time: pending.time,
        data: { role: 'user', content: normalizedConsentText(text) },
      }, pending.address)
      return { ...recorded, topicWriteApplied: true }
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

  function memoryOverride(st) {
    if (existsSync(join(st.dir, '.pending.json'))) return st.manualMemoryExcerpt
    const edited = readText(join(st.dir, 'memory.md'))
    if (!edited || digestId(edited) === st.memoryHash ||
        (!st.memoryHash && edited.startsWith('【自动上下文存档'))) return st.manualMemoryExcerpt
    const priorRules = formatRules(st.rules)
    if (priorRules && edited.startsWith(priorRules + '\n\n')) return edited.slice(priorRules.length + 2)
    if (priorRules && edited === priorRules) return ''
    return edited
  }

  function historyDigest(st, {
    editedMemory = memoryOverride(st), holdTopic = Boolean(st.topicWrite), stableSnapshot = false,
  } = {}) {
    const heading = '【上下文存档 · 历史参考】\n目录 ' + st.dir
    const lines = [heading]
    if (st.drift.pending && !holdTopic) lines.push(TOPIC_NOTICE)
    const pending = existsSync(join(st.dir, '.pending.json'))
    if (editedMemory) lines.push('手工编辑的历史参考摘录 ' + quoteExcerpt(editedMemory, 1000))
    if (st.profile) {
      let profile = st.profile
      const raw = pending ? '' : readText(join(st.dir, 'profile.json'))
      if (raw && st.profileHash && digestId(raw) !== st.profileHash) {
        const edited = JSON.parse(raw)
        if (edited?.v === 1) profile = edited
      }
      lines.push(buildMemory(profile, [], {
        maxChars: Math.max(400, config.maxMemoryChars - 950), folder: st.dir, includeTimestamp: !stableSnapshot,
      }))
    } else {
      lines.push('已确认压缩 ' + st.compressions + ' 次；记录手工检查点 ' + st.checkpoints + ' 次。')
      const goal = contextExcerpt(st.firstGoal)
      if (goal) lines.push('归档中首条目标摘录 ' + quoteExcerpt(goal, 120))
    }
    // Native runtime reminders compare exact text. Use excerpts captured at a
    // compaction or profile rebuild, while explicit reads can show newer ones.
    const { users, assistant } = stableSnapshot ? st.snapshotExcerpts : recentPrimaryExcerpts(st, st.profileThroughSeq)
    const render = (entry, role) => inPrimaryTopic(st, entry) ? historicalLine(entry, role) : ''
    const recentLines = [
      ...users.map((entry) => render(entry, '用户')),
      ...assistant.map((entry) => render(entry, '助手')),
    ].filter(Boolean)
    // Put recent evidence before the larger profile so the cap cannot hide it.
    if (recentLines.length) lines.splice(1, 0, '最近消息历史摘录\n' + recentLines.join('\n'))
    return lines.join('\n\n')
  }

  function textFor(agent, opts = {}) {
    const id = agent?.session?.id
    if (!id) return ''
    const gate = getSessionGate(id)
    if (!gate.enabled) return ''
    const st = loadState(id, locate(id))
    const pending = currentTopicWrite(st, gate)
    const historical = st.events && (opts.allowInitial || st.profile || st.compressions)
    const sessionLabel = id.length <= 256
      ? JSON.stringify(id).replace(/[<>\x60]/g, (character) => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'))
      : '请在宿主中核对当前会话 ID'
    const notice = pending ? [
      '【新话题写入待确认】尚未写入这条消息。',
      '当前会话 ID ' + sessionLabel + '；写入请求 ID ' + pending.id + '。',
      '请先询问用户写入这条消息还是跳过。此决定只影响归档写入。',
    ].join('\n') : (opts.stableSnapshot && st.drift.pending ? TOPIC_NOTICE : '')
    const history = historical ? historyDigest(st, { holdTopic: Boolean(notice), stableSnapshot: opts.stableSnapshot }) : ''
    return withRules(st.rules, history, notice)
  }

  function ruleSnapshotFor(value) {
    const id = idOf(value)
    const st = loadState(id, locate(id))
    return { rules: st.rules, revision: st.rulesRevision }
  }

  function rulesById(value) { return ruleSnapshotFor(value).rules }
  function rulesRevisionFor(value) { return ruleSnapshotFor(value).revision }

  function ruleContextFor(value) {
    const id = idOf(value)
    if (!getSessionGate(id).enabled) return ''
    return formatRules(rulesById(id))
  }

  function notesById(value) {
    const id = idOf(value)
    return loadState(id, locate(id)).notes
  }

  function mutateEntry(field, value, entryId, text, expected = {}, hard) {
    const id = idOf(value)
    const key = ruleIdOf(entryId)
    const isRule = field === 'rules'
    if (hard !== undefined && typeof hard !== 'boolean') throw new Error('Hard rule must be a boolean')
    const gate = getSessionGate(id)
    if (!gate.enabled) throw new Error('Archive is disabled for this session')
    return withArchiveLock(rootDir, () => {
      const live = getSessionGate(id)
      if (!live.enabled) throw new Error('Archive is disabled for this session')
      if (live.epoch !== gate.epoch || (expected.epoch !== undefined && live.epoch !== expected.epoch)) {
        throw new Error('Archive session changed before the entry could be saved')
      }
      const existingDir = locate(id)
      if (isArchiveFolder(existingDir)) recover(existingDir, id)
      const st = loadState(id, existingDir)
      const entries = st[field].slice()
      const index = entries.findIndex((entry) => entry.id === key)
      const previous = entries[index]
      const wasHard = previous?.hard === true
      if ((Object.hasOwn(expected, 'expected') && (previous?.text ?? null) !== expected.expected) ||
          (Object.hasOwn(expected, 'hard') && wasHard !== expected.hard) ||
          (isRule && Object.hasOwn(expected, 'revision') && st.rulesRevision !== expected.revision)) {
        throw new Error('Archive entry changed since confirmation was requested')
      }
      if (text === undefined) {
        if (index === -1) return entries
        entries.splice(index, 1)
      } else {
        const isHard = isRule && (hard ?? wasHard)
        if (isRule && previous?.text === text && wasHard === isHard) return entries
        const entry = { id: key, text }
        if (isHard) entry.hard = true
        if (index === -1) entries.push(entry)
        else entries[index] = entry
      }
      if (text !== undefined && entries.length > RULE_COUNT_MAX) {
        throw new Error('Session ' + field + ' would exceed the limit of ' + RULE_COUNT_MAX + ' entries')
      }
      if (text !== undefined && isRule && formatRules(entries).length > config.maxMemoryChars) {
        throw new Error('Session rules would exceed the digest budget of ' + config.maxMemoryChars + ' UTF-16 code units')
      }
      st.dir = prepareDirectory(id)
      const mirrors = { writeRules: isRule, writeNotes: !isRule }
      if (isRule) {
        if (st.rulesRevision >= Number.MAX_SAFE_INTEGER) throw new Error('Archive rules revision limit reached')
        st.rulesRevision += 1
        st.manualMemoryExcerpt = clip(memoryOverride(st), 1000)
        const history = st.events || st.manualMemoryExcerpt ? historyDigest(st, { editedMemory: st.manualMemoryExcerpt }) : ''
        mirrors.memory = recordSavedMemory(st, withRules(entries, history))
      }
      st[field] = entries
      archiveUpdate(st, [], mirrors)
      return entries
    })
  }

  function setRuleById(value, id, text, expected, hard) { return mutateEntry('rules', value, id, ruleTextOf(text), expected, hard) }
  function removeRuleById(value, id, expected) { return mutateEntry('rules', value, id, undefined, expected) }
  function setNoteById(value, id, text, expected) { return mutateEntry('notes', value, id, ruleTextOf(text), expected) }
  function removeNoteById(value, id, expected) { return mutateEntry('notes', value, id, undefined, expected) }

  function evidenceSource(value) {
    const id = idOf(value)
    const gate = getSessionGate(id)
    if (!gate.enabled) {
      return { session: id, enabled: false, folder: '', recordsBytes: 0, factsBytes: 0, recordsStartSeq: null }
    }
    const st = loadState(id, locate(id))
    return {
      session: id, enabled: true, folder: st.dir, epoch: gate.epoch,
      recordsBytes: st.recordsBytes, factsBytes: st.factsBytes, recordsStartSeq: st.recordsStartSeq,
      gap: st.gap || st.truncated || gate.interrupted,
    }
  }

  function topicNoticeFor(value) {
    const id = idOf(value)
    const gate = getSessionGate(id)
    if (!gate.enabled) return ''
    const st = loadState(id, locate(id))
    return st.drift.pending && !currentTopicWrite(st, gate) ? TOPIC_NOTICE : ''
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
    const gateBefore = getSessionGate(id)
    if (!gateBefore.enabled) return { ...stateById(id), driftApplied: false }
    return withArchiveLock(rootDir, () => {
      const gate = getSessionGate(id)
      const dir = locate(id)
      if (gate.enabled && gate.epoch === gateBefore.epoch && isArchiveFolder(dir)) recover(dir, id)
      const st = loadState(id, dir)
      if (!gate.enabled || gate.epoch !== gateBefore.epoch || !st.events || st.compressions < config.profileThreshold ||
          (driftAction && (!st.drift.pending || currentTopicWrite(st, gate)))) {
        return { ...sessionOutput(st, gate), driftApplied: false }
      }
      if (driftAction === 'update') {
        if (!Number.isSafeInteger(st.drift.candidateStartSeq)) {
          throw new Error('Topic candidate start unavailable. Discuss the new topic again before confirming.')
        }
        st.primaryTopicStartSeq = st.drift.candidateStartSeq
        st.primaryTopicGoal = st.drift.candidateGoal
        st.primaryTopicExcluded = st.drift.candidateExcluded
      }
      if (driftAction) {
        st.drift.pending = false
        st.drift.askedAt = 0
        st.drift.lowStreak = 0
        st.drift.candidateStartSeq = null
        st.drift.candidateGoal = ''
        st.drift.candidateTerms = []
        st.drift.candidateExcluded = []
        st.drift.cooldownUntil = driftAction === 'keep' ? Date.now() + 6 * 3600_000 : 0
      }
      const facts = factsFor(st)
      const mirrors = driftAction === 'keep' ? {} : profileUpdate(st, facts, driftAction === 'update')
      if (driftAction !== 'keep') st.snapshotExcerpts = recentPrimaryExcerpts(st)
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
      return { ...sessionOutput(st, gate), driftApplied: Boolean(driftAction) }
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
    rebuildById, driftById, refreshById, rulesById, ruleSnapshotFor, rulesRevisionFor, setRuleById, removeRuleById, ruleContextFor,
    notesById, setNoteById, removeNoteById, evidenceSource, topicNoticeFor, topicWritePendingFor, resolveTopicWrite,
    rebuild: (session) => session?.id ? rebuildById(session.id) : null,
    driftAction: (session, action) => session?.id ? driftById(session.id, action) : null,
    refresh: (session) => session?.id ? refreshById(session.id) : null,
    directory, listSessions,
  }
}
