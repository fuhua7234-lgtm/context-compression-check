// 主题、历史摘录与摘要。档案提供取证线索，授权来自当前对话。
import {
  cleanText, clip, contextExcerpt, entities, firstSentence, isBoilerplate,
  normalizeFact, quoteExcerpt, redact, sentences, similarity, terms,
} from './text.js'

const MAX_KEYWORDS = 12
const MAX_LIST = 8
const MAX_FACTS = 500
const ROLE_NAMES = { user: '用户消息', assistant: '助手消息', tool: '工具记录' }
const termsByFact = new WeakMap()

const SECTIONS = [
  { field: 'goals', label: '目标与要求', pattern: /(要|需要|做|实现|希望|目标|必须|不要|不能|支持|加|改|修|迁移|安装|部署)/, roles: { user: 3 }, count: 8 },
  { field: 'constraints', label: '约束', pattern: /(不能|不要|必须|只能|安全|权限|隐私|限制|红线|禁止|别)/, roles: { user: 3 }, count: 6 },
  { field: 'decisions', label: '决策线索', pattern: /(决定|采用|改成|方案|结论|选择|保留|放弃|用.*而不是|最终)/, roles: { user: 2, assistant: 3 }, count: 6 },
  { field: 'openTasks', label: '待办线索', pattern: /(待|下一步|还没|尚未|TODO|未完成|要做|需要补|稍后|之后)/, roles: { user: 3, assistant: 2 }, count: 6 },
  { field: 'preferences', label: '偏好线索', pattern: /(喜欢|偏好|风格|简洁|别|不要|习惯)/, roles: { user: 3 }, count: 5 },
]

export function emptyProfile() {
  return {
    v: 1, version: 0, updatedAt: 0, compressions: 0, topic: '', summary: '',
    keywords: [], goals: [], constraints: [], decisions: [], openTasks: [],
    entities: [], preferences: [], topicHistory: [], factCount: 0, references: {},
  }
}

function availableFacts(facts) {
  return (facts || []).slice(-MAX_FACTS).flatMap((fact) => {
    if (!fact || !Object.hasOwn(ROLE_NAMES, fact.role) || isBoilerplate(fact.text)) return []
    const text = redact(contextExcerpt(fact.text))
    if (!text) return []
    return [text === fact.text ? fact : { ...fact, text }]
  })
}

function factTerms(fact) {
  let result = termsByFact.get(fact)
  if (!result || result.text !== fact.text) {
    result = { text: fact.text, terms: terms(fact.text, 60) }
    termsByFact.set(fact, result)
  }
  return result.terms
}

function mergeKeywords(prev, next) {
  const map = new Map()
  for (const k of prev || []) map.set(k.term, { term: k.term, weight: (Number(k.weight) || 0) * 0.75, count: Number(k.count) || 0 })
  for (const k of next) {
    const existing = map.get(k.term)
    if (existing) { existing.weight += k.weight; existing.count += 1 }
    else map.set(k.term, { ...k, count: 1 })
  }
  return [...map.values()].sort((a, b) => b.weight - a.weight).slice(0, MAX_KEYWORDS)
}

function historyReference(text, record) {
  const item = { text: clip(redact(cleanText(text)), 220) }
  if (Object.hasOwn(ROLE_NAMES, record?.role) && Number.isSafeInteger(record.seq) && record.seq >= 0) {
    item.role = record.role
    item.seq = record.seq
    if (Number.isFinite(record.time)) item.time = record.time
  }
  return item
}

function storedReferences(profile, field) {
  const tracked = profile?.references?.[field]
  if (Array.isArray(tracked)) return tracked.filter((r) => typeof r?.text === 'string').map((r) => historyReference(r.text, r))
  const legacy = profile?.[field]
  return Array.isArray(legacy) ? legacy.filter((text) => typeof text === 'string').map((text) => historyReference(text)) : []
}

function mergeReferences(previous, next, limit = MAX_LIST) {
  const out = []
  for (const candidate of [...next, ...previous]) {
    const normalized = normalizeFact(candidate.text)
    if (normalized.length < 4) continue
    if (out.some((item) => normalizeFact(item.text) === normalized || similarity(item.text, candidate.text) > 0.86)) continue
    out.push(candidate)
    if (out.length >= limit) break
  }
  return out
}

function collectReferences(facts, section) {
  const hits = []
  for (const fact of facts) {
    const weight = section.roles[fact.role]
    if (!weight) continue
    for (const sentence of sentences(fact.text)) {
      if (!section.pattern.test(sentence)) continue
      hits.push({
        reference: historyReference(sentence, fact),
        score: weight + (sentence.length >= 12 ? 1 : 0),
      })
    }
  }
  hits.sort((a, b) => b.score - a.score || (b.reference.seq ?? -1) - (a.reference.seq ?? -1))
  return mergeReferences([], hits.map((hit) => hit.reference), section.count)
}

export function buildProfile({
  facts = [], prev = null, compressions = 0, firstGoal = '', now = Date.now(), focusRecent = false,
  primaryTopicStartSeq = null, primaryTopicGoal = '', resetTopic = false,
}) {
  const previous = prev?.v === 1 ? prev : emptyProfile()
  const scoped = Number.isSafeInteger(primaryTopicStartSeq)
  const sameTopic = !resetTopic && (!scoped || previous.primaryTopicStartSeq === primaryTopicStartSeq)
  const base = sameTopic ? previous : emptyProfile()
  const available = availableFacts(facts).filter((f) =>
    (f.role === 'user' || f.role === 'assistant') && (!scoped || f.seq >= primaryTopicStartSeq))
  const usable = focusRecent && !scoped ? available.slice(-120) : available
  const maxSeq = usable.reduce((max, f) => Math.max(max, f.seq || 0), 1)
  const weights = new Map()
  for (const fact of usable) {
    const role = fact.role === 'user' ? 3 : 2
    const recency = 0.5 + 0.5 * Math.min(1, (fact.seq || 0) / maxSeq)
    for (const term of factTerms(fact)) weights.set(term.term, (weights.get(term.term) || 0) + term.weight * role * recency)
  }
  const ranked = [...weights.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, MAX_KEYWORDS)
  const keywords = mergeKeywords(base.keywords, ranked.map(([term, weight]) => ({ term, weight: Math.round(weight * 100) / 100 })))
  const fields = {}
  const references = {}
  for (const section of SECTIONS) {
    const matches = collectReferences(usable, section)
    references[section.field] = mergeReferences(storedReferences(base, section.field), matches)
    fields[section.field] = references[section.field].map((reference) => reference.text)
  }

  const firstUser = usable.find((fact) => fact.role === 'user')
  const lastUser = usable.findLast((fact) => fact.role === 'user')
  const candidate = scoped
    ? firstSentence(contextExcerpt(primaryTopicGoal)) || base.topic || firstSentence(firstUser?.text || '')
    : focusRecent ? firstSentence(lastUser?.text || '')
      : base.topic || firstSentence(firstUser?.text || contextExcerpt(firstGoal))
  const topic = clip(redact(cleanText(candidate || keywords.slice(0, 4).map((k) => k.term).join(' / '))), 90)
  const topicHistory = [...(base.topicHistory || [])]
  if (topic && topic !== base.topic) topicHistory.push(topic)
  const summaries = [topic, keywords.slice(0, 5).map((k) => k.term).join('、')].filter(Boolean)
  const entityRefs = usable.flatMap((fact) => entities(fact.text, 6).map((entity) => historyReference(entity, fact)))
  references.entities = mergeReferences(storedReferences(base, 'entities'), entityRefs, 10)
  return {
    v: 1,
    version: (Number(previous.version) || 0) + 1,
    primaryTopicStartSeq,
    primaryTopicGoal,
    updatedAt: now,
    compressions: Number(compressions) || 0,
    topic,
    summary: clip(summaries.join(' · '), 180),
    keywords,
    ...fields,
    references,
    entities: references.entities.map((reference) => reference.text),
    topicHistory: topicHistory.slice(-6),
    factCount: usable.length,
  }
}

function referenceLine(reference) {
  const source = Number.isSafeInteger(reference.seq)
    ? (ROLE_NAMES[reference.role] || '归档记录') + ' #' + reference.seq
    : '旧记录，原消息未定位'
  return '- [' + source + '] ' + quoteExcerpt(reference.text, 200)
}

export function buildMemory(profile, facts, { maxChars = 3000, folder = '', now = Date.now(), includeTimestamp = true } = {}) {
  const lines = ['【归档历史摘录】仅供核对。操作授权和当前要求以当前对话为准。']
  const generated = includeTimestamp ? 'generated ' + new Date(now).toISOString() + '; ' : ''
  const footer = '按消息编号在归档日志中核对可用摘录。\n<!-- ' + generated + 'context-archive-references=1 -->'
  const limit = Math.max(0, maxChars - footer.length - 2)
  if (limit < lines[0].length) return clip(lines[0], maxChars)
  const header = (line) => {
    if ([...lines, line].join('\n').length <= limit) lines.push(line)
  }
  if (folder) header('归档目录 ' + quoteExcerpt(folder, 230))
  if (profile?.topic) header('本会话主主题 v' + (Number(profile.version) || 0) + ' ' + quoteExcerpt(profile.topic, 100))
  const add = (title, entries) => {
    let headed = false
    for (const reference of entries) {
      const line = referenceLine(reference)
      const append = headed ? [line] : ['', title + '（历史摘录）', line]
      if ([...lines, ...append].join('\n').length > limit) break
      lines.push(...append)
      headed = true
    }
  }

  for (const section of SECTIONS) add(section.label, storedReferences(profile, section.field).slice(0, 3))
  const recent = availableFacts(facts).slice(-4).reverse().map((fact) => historyReference(fact.text, fact))
  add('近期消息', mergeReferences([], recent, 4))
  add('路径与关键实体', storedReferences(profile, 'entities').slice(0, 3))
  return lines.join('\n') + '\n\n' + footer
}

export function driftOf(profile, text, threshold = 0.18) {
  const keywords = profile?.keywords || []
  const message = terms(contextExcerpt(text), 60)
  if (!keywords.length || !message.length) return null
  const messageWords = new Set(message.map((keyword) => keyword.term))
  const known = new Set(keywords.map((keyword) => keyword.term))
  const matchedProfile = keywords.filter((keyword) => messageWords.has(keyword.term))
  const matchedMessage = message.filter((keyword) => known.has(keyword.term))
  const weight = (list) => list.reduce((total, keyword) => total + keyword.weight, 0)
  // Measure each fraction in its own weight scale. The profile grows with
  // repeated messages, while each new message has only local term weights.
  const coverage = weight(matchedProfile) / weight(keywords)
  const novelty = 1 - weight(matchedMessage) / weight(message)
  const score = 0.65 * coverage + 0.35 * (1 - novelty)
  const low = score < threshold || (novelty > 0.82 && coverage < threshold)
  const shared = matchedMessage.slice(0, 8).map((keyword) => keyword.term)
  const newTerms = message.filter((keyword) => !known.has(keyword.term)).slice(0, 6).map((keyword) => keyword.term)
  return { coverage, novelty, score, low, shared, newTerms }
}

export { firstSentence }
