import { countHanCharacters } from './prose.js'

const JSON_ONLY = /^(?:每次回复只(?:能)?输出(?:合法)?\s*JSON[。.]?|(?:every|each) reply must output only valid JSON\.?)$/iu
const CHINESE_LITERAL = /^每次回复(必须|不得)包含\s*「([^「」\r\n]+)」[。.]?$/u
const ENGLISH_LITERAL = /^(?:every|each) reply must (not )?contain "([^"\r\n]+)"\.?$/iu
const HAN_RANGE = /^每次回复写\s*([0-9]{1,6})\s*[-–—−~～至到]\s*([0-9]{1,6})\s*(?:个\s*)?(?:中文\s*)?汉字[。.]?$/u

/** Return explicitly saved, executable hard rules in their original order. */
export function hardRulesOf(entries) {
  if (!Array.isArray(entries)) return []
  return entries.filter(entry => entry?.hard === true &&
    typeof entry.id === 'string' && entry.id.trim() &&
    typeof entry.text === 'string' && entry.text.trim())
}

function checkRule(reply, source) {
  if (typeof reply !== 'string' || typeof source !== 'string') return 'review'
  const rule = source.trim()
  if (JSON_ONLY.test(rule)) {
    try {
      JSON.parse(reply)
      return 'pass'
    } catch {
      return 'fail'
    }
  }

  const chinese = CHINESE_LITERAL.exec(rule)
  const english = chinese ? null : ENGLISH_LITERAL.exec(rule)
  const literal = chinese || english
  if (literal) {
    const required = chinese ? chinese[1] === '必须' : !english[1]
    return reply.includes(literal[2]) === required ? 'pass' : 'fail'
  }

  const range = HAN_RANGE.exec(rule)
  if (range) {
    const min = Number(range[1])
    const max = Number(range[2])
    if (min < 1 || min > max || max > 100_000) return 'review'
    const count = countHanCharacters(reply)
    return count >= min && count <= max ? 'pass' : 'fail'
  }
  return 'review'
}

/** Check only unambiguous local predicates. Other rules need semantic review. */
export function checkHardReply(text, hardRules) {
  if (!Array.isArray(hardRules)) return []
  return hardRules.map(rule => ({ id: rule?.id, result: checkRule(text, rule?.text) }))
}
