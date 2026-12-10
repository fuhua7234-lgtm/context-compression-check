export const NOVEL_WORD_COUNT_RULE_ID = 'novel-word-count'

const MAX_HAN_BOUND = 100_000
const NOVEL_BODY = /^(?:请(?:把|将)?\s*)?(?:本会话(?:中|里)?\s*)?(?:(?:每一?轮|每一?次|本轮|本次)\s*)?(?:(?:最终(?:发给用户|给用户|发送)|续写)的\s*)?小说\s*正文\s*[：:]?\s*/u
const EXAMPLE_CLAUSE = /^(?:例如|比方说|比如|示例|假设|如果|除非|参考样例|仅供参考)/u
const AMBIGUOUS_LIMIT = /(?:字数|长度)(?:不限|不作硬性要求)|(?:或者|或是|可选择)\s*(?:不限|无上限|无下限|不设限)|(?:不[必用须]|无需)\s*(?:限制|约束|校验|遵守)\s*(?:小说正文)?(?:的)?(?:字数|长度)/u
const HAN_UNIT = '(?:个\\s*)?(?:中文\\s*)?汉字'
const RANGE = new RegExp('^(?:应写|必须写|写|应为|必须为|控制在|限定在|限制在|限制为|保持在|在|为)?\\s*(\\d{1,6})\\s*(?:[-–—−~～]|至|到)\\s*(\\d{1,6})\\s*' + HAN_UNIT + '(?:之间)?$', 'u')
const MINIMUM = new RegExp('^(?:应当|应|必须|须)?(?:至少|不少于|不低于|最低(?:为|是)?|最少(?:为|是)?|下限(?:为|是)?)(?:写)?\\s*(\\d{1,6})\\s*' + HAN_UNIT + '$', 'u')
const MAXIMUM = new RegExp('^(?:应当|应|必须|须)?(?:至多|不多于|不高于|不超过|最高(?:为|是)?|最多(?:为|是)?|上限(?:为|是)?)(?:写)?\\s*(\\d{1,6})\\s*' + HAN_UNIT + '$', 'u')

const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/gu
const NON_PROSE_TAG = /<(think|analysis|reasoning|draft|script|style|pre|code)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu
const FENCE = /^ {0,3}(\x60{3,}|~{3,})(.*)$/u
const HEADING = /^ {0,3}#{1,6}(?:\s|$)/u
const LINK_REFERENCE = /^ {0,3}\[[^\]\n]+\]:\s*\S/u
const SETEXT = /^ {0,3}(?:=+|-+)[ \t]*$/u
const INLINE_CODE = /(?<!\x60)(\x60+)(?!\x60)[\s\S]*?(?<!\x60)\1(?!\x60)/gu
const MARKDOWN_LINK = /(!?)\[([^\]\n]*)\]\((?:\\.|[^()\\\n]|\([^()\n]*\))*\)/gu
const MARKDOWN_REFERENCE = /(!?)\[([^\]\n]*)\]\[[^\]\n]*\]/gu
const HTML_TAG = /<\/?[a-z][^<>]*>/giu
const URL = /(?:https?:\/\/|www\.)[^\s<>\[\]，。！？；：「」『』（）]+/giu
const NUMBER_ENTITY = /&#(x[0-9a-f]{1,6}|[0-9]{1,7});/giu
const HAN = /\p{Unified_Ideograph}|\u3007|(?=\p{Script=Han})[\uF900-\uFAFF\u{2F800}-\u{2FA1F}]/gu

export function countHanCharacters(text) {
  return typeof text === 'string' ? (text.match(HAN) || []).length : 0
}

export function countHan(text) {
  if (typeof text !== 'string') return 0
  const lines = text.replace(HTML_COMMENT, '').replace(NON_PROSE_TAG, '').split(/\r\n?|\n/u)
  const prose = []
  let fence = ''
  for (const [index, line] of lines.entries()) {
    const marker = FENCE.exec(line)
    if (fence) {
      if (marker?.[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = ''
      continue
    }
    if (marker) { fence = marker[1]; continue }
    if (HEADING.test(line) || LINK_REFERENCE.test(line) || (line.trim() && SETEXT.test(lines[index + 1] ?? ''))) continue
    prose.push(line)
  }
  const linkLabel = (_match, image, label) => image ? '' : label
  const body = prose.join('\n')
    .replace(INLINE_CODE, '')
    .replace(MARKDOWN_LINK, linkLabel)
    .replace(MARKDOWN_REFERENCE, linkLabel)
    .replace(HTML_TAG, '')
    .replace(URL, '')
    .replace(NUMBER_ENTITY, (entity, code) => {
      const value = /^x/i.test(code) ? Number.parseInt(code.slice(1), 16) : Number(code)
      return value <= 0x10ffff ? String.fromCodePoint(value) : entity
    })
  return countHanCharacters(body)
}

function validBound(value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_HAN_BOUND
}

export function proseBounds(rules) {
  if (!Array.isArray(rules)) return null
  const entries = rules.filter((rule) => rule?.id === NOVEL_WORD_COUNT_RULE_ID)
  if (entries.length !== 1 || typeof entries[0].text !== 'string') return null
  const text = entries[0].text.normalize('NFKC')
  if (AMBIGUOUS_LIMIT.test(text)) return null
  let min = null
  let max = null
  for (const sentence of text.split(/[。！？!?；;\n]/u)) {
    if (EXAMPLE_CLAUSE.test(sentence.trim())) continue
    let continuation = false
    for (const part of sentence.split(/[，,]|(?:并且|且)/u)) {
      const clause = part.trim()
      if (EXAMPLE_CLAUSE.test(clause)) break
      const scope = NOVEL_BODY.exec(clause)
      if (!scope && !continuation) continue
      const expression = scope ? clause.slice(scope[0].length).trim() : clause
      const range = scope && RANGE.exec(expression)
      const lower = range || MINIMUM.exec(expression)
      const upper = range || MAXIMUM.exec(expression)
      continuation = Boolean(lower || upper)
      if (lower) {
        const value = Number(lower[1])
        if (!validBound(value) || (min !== null && min !== value)) return null
        min = value
      }
      if (upper) {
        const value = Number(range ? range[2] : upper[1])
        if (!validBound(value) || (max !== null && max !== value)) return null
        max = value
      }
    }
  }
  if ((min === null && max === null) || (max !== null && (min ?? 1) > max)) return null
  return { min: min ?? 1, max }
}

export function isStandaloneProseLengthRule(rule) {
  if (rule?.id !== NOVEL_WORD_COUNT_RULE_ID || typeof rule.text !== 'string') return false
  const text = rule.text.normalize('NFKC').trim().replace(/[。！？!?；;]+$/u, '')
  const scope = NOVEL_BODY.exec(text)
  if (!scope) return false
  const expression = text.slice(scope[0].length).trim()
  return RANGE.test(expression) || MINIMUM.test(expression) || MAXIMUM.test(expression)
}

export function validateProse(text, bounds) {
  const hanCount = countHan(text)
  if (bounds == null) return { hanCount, min: null, max: null, pass: true }
  const { min, max = null } = bounds
  if (!validBound(min) || (max !== null && (!validBound(max) || max < min))) {
    return { hanCount, min: null, max: null, pass: false }
  }
  return { hanCount, min, max, pass: hanCount >= min && (max === null || hanCount <= max) }
}
