// 文本处理：分词、去噪、脱敏、相似度。纯函数，无 IO。
const CJK = /[\u4e00-\u9fa5]/
const MAX_TERMS = 80

let segmenter = null
try { segmenter = new Intl.Segmenter('zh', { granularity: 'word' }) } catch { segmenter = null }

const STOP = new Set([
  '我们', '这个', '那个', '然后', '可以', '需要', '就是', '不是', '一个', '没有', '什么',
  '因为', '所以', '但是', '如果', '已经', '现在', '还是', '这样', '那样', '时候', '问题',
  '东西', '地方', '感觉', '知道', '觉得', '应该', '可能', '一下', '进行', '使用', '通过',
  '以及', '并且', '或者', '而且', '不过', '其实', '目前', '之后', '之前', '这里', '那里',
  '其中', '这种', '那种', '一些', '这些', '那些', '自己', '大家', '用户', '助手', '会话',
  '上下', '下文', '文档', '文件', '内容', '信息', '功能', '工具', '时候', '现在', '今天',
  '明天', '昨天', '我们', '你们', '他们', '她们', '它们', '这个', '那个', '哪个', '这么',
  '那么', '怎么', '怎样', '为什么', '是不是', '有没有', '能不能', '要不要', '会不会',
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'are', 'was', 'were', 'you', 'your',
  'have', 'has', 'not', 'but', 'can', 'will', 'what', 'when', 'where', 'how', 'why', 'all',
  'any', 'our', 'out', 'use', 'via', 'per', 'into', 'than', 'then', 'them', 'they', 'their',
  'there', 'here', 'about', 'over', 'under', 'more', 'most', 'some', 'such', 'only', 'also',
  'just', 'like', 'get', 'got', 'make', 'made', 'need', 'want', 'used', 'using', 'and/or',
  'the', 'a', 'an', 'of', 'to', 'in', 'on', 'at', 'by', 'is', 'it', 'as', 'be', 'or', 'if',
])

export function clip(s, n) {
  const t = String(s ?? '')
  return t.length > n ? `${t.slice(0, Math.max(0, n - 1))}…` : t
}

export function cleanText(s) {
  return String(s ?? '').replace(/\r\n/g, '\n').replace(/\u0000/g, '').trim()
}

const CREDENTIAL = /(\b(?:[A-Za-z0-9]+[_-])*(?:api[_-]?key|private[_-]?key|secret[_-]?access[_-]?key|token|secret|password|passwd|authorization)\b["']?\s*[:=]\s*)("(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?|\[REDACTED\]|(?:Bearer|Basic)\s+(?:\[REDACTED\]|[^\s"',;}\]]+)|[^\s"',;}\]]+)/gi

export function redact(s) {
  return String(s ?? '')
    .replace(/-----BEGIN ((?:[A-Z]+ )*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(CREDENTIAL, (_match, prefix, value) => {
      const quote = value[0] === '"' || value[0] === "'" ? value[0] : ''
      return prefix + quote + '[REDACTED]' + quote
    })
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[REDACTED_KEY]')
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, '[REDACTED_HEX]')
}

const REFERENCE_BOUNDARY = /(?:附件|材料|文件|示例|样例|引用|摘录|原文|文档)(?:原文|正文|内容|仅供|如下|[：:])|(?:仅供|只供)(?:核对|评审|参考|阅读)|(?:例如|例子|for example)\s*[：:]|(?:below is|following is|attached|quoted)\s+(?:(?:the|an?)\s+)?(?:document|example|source|transcript|text|content)|^\s*(?:attachment|example|source text|quoted text|document|transcript)\s*:|<(?:attachment|document|source|example|quote|untrusted(?:_text)?)(?=[\s>])/i
const REVIEW_SCOPE = /^\s*(?:(?:请|只|仅).{0,8}(?:评审|审查|检查|核对|分析).{0,10}(?:示例|附件|这段|材料|原文)|please (?:only )?(?:review|check|inspect|audit) (?:this |the |attached )?(?:attachment|example|document|source))/i

// Preserve direct text surrounding explicit Markdown quotations. After a pasted
// document marker, keep only earlier text because its end is not reliably known.
export function contextExcerpt(text) {
  const lines = []
  let fence = ''
  for (const line of cleanText(text).split('\n')) {
    const marker = /^\s*(\x60{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (marker?.[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = ''
      continue
    }
    if (marker) { fence = marker; continue }
    if (/^\s*>/.test(line)) continue
    const boundary = REFERENCE_BOUNDARY.exec(line)
    if (boundary) {
      const prefix = line.slice(0, boundary.index)
      const complete = /.*(?:[。！？!?；;]|\.\s)/.exec(prefix)?.[0]
      if (complete) lines.push(complete.trim())
      break
    }
    if (REVIEW_SCOPE.test(line)) {
      const request = line.split(/(?<=[。！？!?]|\.\s)/, 1)[0]
      lines.push(request)
      break
    }
    lines.push(line)
  }
  return lines.join('\n').trim()
}

export function quoteExcerpt(text, max = 200) {
  const excerpt = clip(redact(cleanText(text)).replace(/\s+/g, ' '), max)
  return JSON.stringify(excerpt).replace(/[<>\x60]/g, (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))
}

export function isBoilerplate(s) {
  const t = cleanText(s)
  if (!t) return true
  if (t.startsWith('<system-reminder>') || t.startsWith('<available_skills>')) return true
  if (/system-reminder|<available_skills>|current runtime context|current working directory:|current dsh file policy|time sampled while preparing|browser time zone|available skill catalog changed|approval prompts are disabled|you are the team lead|use list_agents|the team lead and all teammates|agent teams is available|current deepseek harness|phone procedures approved|the following skills are available|【自动上下文存档|自动上下文存档 · 系统生成/i.test(t)) return true
  if (t.startsWith('```') && t.length > 2000) return true
  if (/^(好的|收到|明白|了解|没问题|可以|行|嗯|哦|稍等|接下来|现在|首先|然后|最后)[，。！!,. ]*$/.test(t)) return true
  return false
}

export function terms(text, max = MAX_TERMS) {
  const out = new Map()
  const s = cleanText(text).toLowerCase()
  if (!s) return []
  const add = (term, weight = 1) => {
    if (term.length < 2 || term.length > 40 || STOP.has(term)) return
    out.set(term, (out.get(term) || 0) + weight)
  }
  for (const m of s.matchAll(/[a-z][a-z0-9_.\-]{2,}/g)) add(m[0], 1)
  for (const m of s.matchAll(/[\u4e00-\u9fa5]{2,}/g)) {
    const run = m[0]
    if (segmenter) {
      for (const part of segmenter.segment(run)) {
        if (!part.isWordLike) continue
        const t = part.segment
        if (t.length >= 2) add(t, 1 + Math.min(1.5, (t.length - 2) * 0.2))
      }
      continue
    }
    for (let n = 2; n <= 3; n += 1) {
      for (let i = 0; i + n <= run.length; i += 1) add(run.slice(i, i + n), n === 3 ? 1.2 : 1)
    }
  }
  return [...out.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, max)
    .map(([term, weight]) => ({ term, weight }))
}

export function termMap(text, max = MAX_TERMS) {
  return new Map(terms(text, max).map((t) => [t.term, t.weight]))
}

// 画像关键词对一段文本的覆盖度 + 这段文本的新词比例。
export function relevance(keywords, text) {
  const pm = new Map((keywords || []).map((k) => [k.term, Math.max(0.01, Number(k.weight) || 1)]))
  const tm = termMap(text)
  if (!pm.size || !tm.size) return { coverage: 0, novelty: 0, score: 0, shared: [] }
  let pSum = 0, tSum = 0, inter = 0
  for (const w of pm.values()) pSum += w
  for (const [term, w] of tm) {
    tSum += w
    if (pm.has(term)) inter += w
  }
  const coverage = pSum ? inter / pSum : 0
  const novelty = tSum ? 1 - inter / tSum : 0
  const score = 0.65 * coverage + 0.35 * (1 - novelty)
  return { coverage, novelty, score, shared: [...tm.keys()].filter((t) => pm.has(t)).slice(0, 8) }
}

export function similarity(a, b) {
  const am = termMap(a, 40), bm = termMap(b, 40)
  if (!am.size || !bm.size) return 0
  let inter = 0, union = 0
  for (const [t, w] of am) { union += w; if (bm.has(t)) inter += Math.min(w, bm.get(t)) }
  for (const [t, w] of bm) if (!am.has(t)) union += w
  return union ? inter / union : 0
}

export function sentences(text) {
  return cleanText(text)
    .split(/(?<=[。！？!?；;\n])/)
    .map((s) => s.replace(/^[\s\-*#>]+/, '').trim())
    .filter((s) => s.length >= 6 && s.length <= 400)
}

const ENTITY_RE = [
  /(?:^|\s)(\/[\w./@+-]{3,})/g,
  /(?:^|\s)(~\/[\w./@+-]{2,})/g,
  /\bhttps?:\/\/[^\s)>\]]+/g,
  /\b[A-Za-z]:\\[^\s"'<>|]+/g,
  /\b(?:[a-z][a-z0-9-]*\/)?[a-z][a-z0-9-]*\.(?:js|mjs|ts|json|yaml|yml|md|py|sh|zip)\b/g,
]

export function entities(text, max = 12) {
  const counts = new Map()
  const s = cleanText(text)
  for (const re of ENTITY_RE) {
    for (const m of s.matchAll(re)) {
      const v = (m[1] || m[0]).replace(/[.,;，。；]+$/, '')
      if (v.length < 3) continue
      counts.set(v, (counts.get(v) || 0) + 1)
    }
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, max).map(([v]) => v)
}

export function firstSentence(text) {
  const arr = sentences(text)
  return arr[0] || clip(text, 80)
}

export function normalizeFact(s) {
  return cleanText(s).replace(/\s+/g, ' ').replace(/[，。！？；、,.!?;:：]+$/g, '').slice(0, 80)
}

export function hashId(s) {
  let h = 2166136261
  const t = String(s ?? '')
  for (let i = 0; i < t.length; i += 1) {
    h ^= t.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(36)
}

export function isCjk(s) {
  return CJK.test(String(s ?? ''))
}
