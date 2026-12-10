import { lstat, open } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

const ROLES = ['user', 'assistant', 'tool', 'system']
const ORDERS = ['earliest', 'latest', 'relevance']
const MODES = ['exact', 'ranked']
const PREVIEW_CHARS = 320
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
const filler = new Set([
  'the', 'and', 'or', 'a', 'of', 'in', 'to', 'for', 'is', 'was', 'with',
  '请', '的', '了', '和', '与', '是', '我', '帮', '你', '在', '给',
])

function integer(value, name, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(name + ' must be an integer between ' + min + ' and ' + max)
  }
  return value
}

function choice(value, name, allowed) {
  if (!allowed.includes(value)) throw new Error(name + ' must be one of ' + allowed.join(', '))
  return value
}

function coverageFor(source) {
  if (!source || typeof source.session !== 'string' || !source.session.trim() ||
      typeof source.enabled !== 'boolean') {
    throw new Error('Evidence requires an explicit archive session')
  }
  if (!source.enabled) {
    return { originalsAvailable: false, originalsStartSeq: null, olderExcerptsAvailable: false }
  }
  if (typeof source.folder !== 'string' || !isAbsolute(source.folder)) {
    throw new Error('Evidence requires an absolute session directory')
  }
  const recordsBytes = integer(source.recordsBytes, 'recordsBytes')
  const factsBytes = integer(source.factsBytes, 'factsBytes')
  const originalsStartSeq = source.recordsStartSeq === null ? null : integer(source.recordsStartSeq, 'recordsStartSeq')
  if ((recordsBytes === 0) !== (originalsStartSeq === null)) throw new Error('Invalid original archive coverage')
  return {
    originalsAvailable: recordsBytes > 0,
    originalsStartSeq,
    olderExcerptsAvailable: factsBytes > 0 && originalsStartSeq !== 0,
    gap: source.gap === true,
  }
}

async function* committedLines(folder, basename, byteCount) {
  if (!byteCount) return
  const directory = await lstat(folder)
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('Invalid archive evidence directory')
  const pathname = join(folder, basename)
  const before = await lstat(pathname)
  if (!before.isFile() || before.isSymbolicLink()) throw new Error('Invalid archive evidence file: ' + basename)

  const handle = await open(pathname, 'r')
  try {
    const opened = await handle.stat()
    const currentDirectory = await lstat(folder)
    if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev ||
        !currentDirectory.isDirectory() || currentDirectory.isSymbolicLink() ||
        currentDirectory.ino !== directory.ino || currentDirectory.dev !== directory.dev ||
        opened.size < byteCount) {
      throw new Error('Archive evidence changed during read: ' + basename)
    }

    const stream = handle.createReadStream({ end: byteCount - 1, autoClose: false })
    const decoder = new StringDecoder('utf8')
    let remainder = ''
    let consumed = 0
    try {
      for await (const chunk of stream) {
        consumed += chunk.length
        const lines = (remainder + decoder.write(chunk)).split('\n')
        remainder = lines.pop()
        for (const line of lines) if (line.trim()) yield line
      }
      if (consumed !== byteCount) throw new Error('Archive evidence ended before its committed cursor: ' + basename)
      const tail = remainder + decoder.end()
      if (tail.trim()) throw new Error('Archive evidence has an incomplete committed line: ' + basename)
    } finally {
      stream.destroy()
    }
  } finally {
    await handle.close()
  }
}

function parseRecord(line, evidence) {
  let entry
  try {
    entry = JSON.parse(line)
  } catch {
    throw new Error('Invalid committed archive evidence')
  }
  if (!entry || !Number.isSafeInteger(entry.seq) || entry.seq < 0 ||
      !ROLES.includes(entry.role) || typeof entry.text !== 'string') {
    throw new Error('Invalid committed archive evidence')
  }
  return {
    seq: entry.seq,
    role: entry.role,
    time: Number.isFinite(entry.time) ? entry.time : null,
    type: typeof entry.type === 'string' ? entry.type : evidence === 'excerpt' ? 'legacy/fact' : null,
    source: typeof entry.source === 'string' ? entry.source : null,
    evidence,
    text: entry.text,
  }
}

async function* evidenceRows(source, coverage, { afterSeq = -1, beforeSeq = Infinity } = {}) {
  const start = coverage.originalsStartSeq
  if (coverage.olderExcerptsAvailable && (start === null || afterSeq < start - 1)) {
    for await (const line of committedLines(source.folder, 'facts.jsonl', source.factsBytes)) {
      const row = parseRecord(line, 'excerpt')
      if ((start === null || row.seq < start) && row.seq > afterSeq && row.seq < beforeSeq) yield row
    }
  }
  if (coverage.originalsAvailable && beforeSeq > start) {
    for await (const line of committedLines(source.folder, 'records.jsonl', source.recordsBytes)) {
      const row = parseRecord(line, 'original')
      if (row.seq > afterSeq && row.seq < beforeSeq) yield row
    }
  }
}

function normalize(value) { return value.normalize('NFKC').toLowerCase() }

function searchTerms(value) {
  const terms = new Set()
  const groups = value.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|[^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\s]+/gu) || []
  for (const group of groups) {
    const pieces = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+$/u.test(group)
      ? Array.from(segmenter.segment(group), ({ segment }) => segment)
      : group.match(/[\p{L}\p{N}][\p{L}\p{N}_.:/\\-]*/gu) || []
    for (const piece of pieces) {
      const term = piece.replace(/[.:]+$/, '')
      if (term && !filler.has(term)) terms.add(term)
    }
  }
  return [...terms]
}

function escaped(value) { return value.replace(/[.*+?^\x24(){}|[\]\\]/g, '\\$&') }

function termLocator(term) {
  if (/^[a-z0-9][a-z0-9_.:-]*$/i.test(term)) {
    return new RegExp('(?<![a-z0-9_-])' + escaped(term) + '(?![a-z0-9_-])')
  }
  return { exec: (text) => {
    const index = text.indexOf(term)
    return index < 0 ? null : { index }
  } }
}

function queryMatcher(query, mode) {
  if (query === undefined) return () => ({ match: 'browse', score: 0, anchor: 0 })
  if (mode === 'exact') {
    return (text) => {
      const anchor = text.indexOf(query)
      return anchor < 0 ? null : { match: 'phrase', score: 2, anchor }
    }
  }
  const phrase = normalize(query)
  const terms = searchTerms(phrase)
  const locators = terms.map(termLocator)
  const identifierOnly = terms.length === 1 && terms[0] === phrase && /^[a-z0-9][a-z0-9_.:-]*$/i.test(phrase)
  const component = identifierOnly && /^[a-z][a-z0-9]{2,}$/.test(phrase)
    ? new RegExp('(?<![a-z0-9])' + phrase + '(?![a-z0-9])')
    : null

  return (text) => {
    const normalized = normalize(text)
    const anchor = identifierOnly ? locators[0].exec(normalized)?.index ?? -1 : normalized.indexOf(phrase)
    if (anchor >= 0) return { match: 'phrase', score: 2, anchor }
    // A bare keyword can match one complete component of an identifier.
    const componentHit = component?.exec(normalized)
    if (componentHit) return { match: 'terms', score: 1, anchor: componentHit.index }
    // Require every meaningful term. A partial or unrelated hit is insufficient.
    if (locators.length < 2) return null
    let first = Infinity
    for (const locator of locators) {
      const hit = locator.exec(normalized)
      if (!hit) return null
      first = Math.min(first, hit.index)
    }
    return { match: 'terms', score: 1, anchor: first }
  }
}

function codePoints(value) {
  let count = 0
  for (const _ of value) count += 1
  return count
}

function rawRankedAnchor(text, anchor) {
  const near = Math.min(anchor, text.length)
  if (normalize(text.slice(0, near)).length === anchor) return near

  // Map offsets only for retained hits. Normalizing an expanding character
  // can put several positions inside the same character in the stored text.
  let low = 0
  let high = text.length
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (normalize(text.slice(0, middle)).length < anchor) low = middle + 1
    else high = middle
  }
  return normalize(text.slice(0, low)).length > anchor ? Math.max(0, low - 1) : low
}

function preview(text, anchor) {
  // Match offsets are UTF-16 positions. Convert the small window to the public code-point convention.
  let start = Math.min(text.length, Math.max(0, anchor - 64))
  if (start && /[\uDC00-\uDFFF]/u.test(text[start] || '')) start -= 1
  let end = Math.min(text.length, start + PREVIEW_CHARS)
  if (end && /[\uDC00-\uDFFF]/u.test(text[end] || '')) end -= 1
  return {
    excerpt: (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : ''),
    excerptOffset: codePoints(text.slice(0, start)),
    excerptTruncated: start > 0 || end < text.length,
  }
}

function queryValue(value) {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value.trim() || Array.from(value).length > 500) {
    throw new Error('query must have 1–500 characters')
  }
  return value.trim()
}

function comparison(order) {
  if (order === 'earliest') return (a, b) => a.seq - b.seq
  if (order === 'latest') return (a, b) => b.seq - a.seq
  return (a, b) => b.score - a.score || b.seq - a.seq
}

export async function searchEvidence(source, options = {}) {
  const coverage = coverageFor(source)
  const query = queryValue(options.query)
  const mode = choice(options.mode ?? 'ranked', 'mode', MODES)
  const order = choice(options.order ?? (query ? 'relevance' : 'earliest'), 'order', ORDERS)
  const role = options.role === undefined ? undefined : choice(options.role, 'role', ROLES)
  const limit = integer(options.limit ?? 5, 'limit', 1, 20)
  const beforeSeq = options.beforeSeq === undefined ? Infinity : integer(options.beforeSeq, 'beforeSeq')
  const afterSeq = options.afterSeq === undefined ? -1 : integer(options.afterSeq, 'afterSeq')
  if (beforeSeq <= afterSeq) throw new Error('beforeSeq must be greater than afterSeq')
  const result = { session: source.session, enabled: source.enabled, coverage, hits: [] }
  if (!source.enabled) return result

  const match = queryMatcher(query, mode)
  const compare = comparison(order)
  for await (const row of evidenceRows(source, coverage, { beforeSeq, afterSeq })) {
    if (!row.text || (role && row.role !== role)) continue
    const found = match(row.text)
    if (!found) continue
    const { text, ...attribution } = row
    const { anchor, ...hit } = found
    const candidate = { ...attribution, ...hit }
    const insertAt = result.hits.findIndex((existing) => compare(candidate, existing) < 0)
    if (insertAt < 0 && result.hits.length >= limit) continue
    const rawAnchor = mode === 'ranked' && query ? rawRankedAnchor(text, anchor) : anchor
    result.hits.splice(insertAt < 0 ? result.hits.length : insertAt, 0, {
      ...candidate, ...preview(text, rawAnchor),
    })
    if (result.hits.length > limit) result.hits.pop()
  }
  return result
}

function pageAt(text, offset, limit) {
  const page = []
  let totalChars = 0
  for (const character of text) {
    if (totalChars >= offset && page.length < limit) page.push(character)
    totalChars += 1
  }
  const nextOffset = offset + page.length
  return { text: page.join(''), offset, nextOffset: nextOffset < totalChars ? nextOffset : null, totalChars }
}

export async function readEvidence(source, options = {}) {
  const coverage = coverageFor(source)
  const seq = integer(options.seq, 'seq')
  const offset = integer(options.offset ?? 0, 'offset')
  const limit = integer(options.limit ?? 1200, 'limit', 1, 4000)
  const result = { session: source.session, enabled: source.enabled, coverage, record: null }
  if (!source.enabled) return result

  for await (const row of evidenceRows(source, coverage, { afterSeq: seq - 1, beforeSeq: seq + 1 })) {
    const { text, ...attribution } = row
    result.record = { ...attribution, ...pageAt(text, offset, limit) }
    break
  }
  return result
}
