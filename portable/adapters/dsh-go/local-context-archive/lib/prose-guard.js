// DSH model-stream middleware for an explicitly saved novel length rule.
import { proseBounds, validateProse } from './prose.js'

export const PROSE_REPAIR_PURPOSE = 'context-archive-prose-repair'
const BUFFERED_CHUNKS = 16_000
const BUFFERED_TEXT = 250_000
const DRAFT_EXCERPT = 4_000

function latestUserText(messages) {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    // Runtime context reminders also use the user role, with their own source.
    if (message?.role !== 'user' || (message.source && message.source.kind !== 'user')) continue
    return (Array.isArray(message.content) ? message.content : [])
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text).join('\n').trim()
  }
  return ''
}

function narrativeText(text) {
  return /^[「『“（(]/u.test(text) ||
    /^(?:我|你|他|她|它|他们|她们)[^。！？\n]{0,60}(?:走|回头|转身|看|抬|低声|说|问|笑|站|伸手|握|推开|坐|退|跑|抱|望|点头)[^。！？\n]*[。！？；，]/u.test(text) ||
    /^\p{Script=Han}{1,8}(?:走到|走进|走向|走出|回过身|转过身|垂下眼|抬起头|转身|轻声说|低声说|站在|伸手|握着|推开|望向|点了点头)[^。！？\n]*[。！？；，]/u.test(text)
}

function oneOffOverride(text) {
  const directive = text.match(/^(?:这(?:一)?(?:轮|次|回)|本轮|本次|先)[^。！？\n]{0,45}/u)?.[0]
  if (!directive) return false
  return /(?:不(?:用|必|需要)|无需|别|免)(?:再)?(?:验字|校验|检查字数|管字数|限制字数)|(?:只|就|仅|最多|至少)?写(?:一(?:句|行)|短一点|长一点|短些|长些)|(?:写|限|改成|压到|控制在|约|大概)(?:大约|约|最多|至少|不超过|不低于)?\s*[0-9０-９一二两三四五六七八九十百千]+(?:\s*[–—\-到至～~]\s*[0-9０-９一二两三四五六七八九十百千]+)?\s*(?:个\s*)?(?:字|汉字|中文(?:汉字)?)/u.test(directive)
}

function intentOf(text) {
  if (!text || /^[\/／]/u.test(text)) return 'skip'
  const prompt = text.replace(/^(?:(?:麻烦你|请你|请|能否|帮我)\s*)+/u, '')
  if (oneOffOverride(prompt) ||
      /^(?:好[的吧]?|是的|同意|不同意|确认|批准|撤销|跳过|写入|保留|不保存|要|不要)[。！.!\s]*$/u.test(prompt) ||
      /^(?:为什么|怎么|如何|是什么|这是什么|是否|哪里|哪些|多少|今天几号|现在几点|打开|开启|关闭|暂停|查看|检查|统计|告诉我|解释|查询|搜索|列出|保存|记住|新增|添加|删除|移除|更新|设置|确认(?:保存|写入|跳过)|保留(?:主|当前)主题|切换(?:主|主要|当前)主题)/u.test(prompt) ||
      /^(?:将|把|请将|请把)[^。！？\n]{0,180}(?:保存|记为|设为|写入|删除|移除)[^。！？\n]{0,45}(?:归档|规则|设定|配置)/u.test(prompt)) return 'skip'
  if (/^(?:现在|接下来|再)?\s*(?:继续|接着|续写|接续|往下写|重写|扩写|续上|正文|下一(?:段|章|幕)|展开(?:这|上|下)?一(?:段|章|幕)|写|描写)/u.test(prompt) ||
      narrativeText(prompt)) return 'prose'
  return 'auto'
}

function looksLikeProse(text) {
  if (narrativeText(text.trim())) return true
  const sentences = /[。！？][\s\S]*[。！？]/u.test(text)
  return sentences && (
    /[「『“][^」』”\n]+[」』”]/u.test(text) ||
    (/\r?\n[\t ]*\r?\n/u.test(text) && /(?:回过身|转身|抬起头|垂下眼|低头|低声|脚步|身后|脚下|目光|身影)/u.test(text))
  )
}

function newDraft() {
  return { chunks: [], blocks: new Map(), textSize: 0, finish: null, usage: null }
}

function retain(draft, chunk) {
  draft.chunks.push(chunk)
  const text = chunk.type === 'block-end' ? chunk.block?.text : chunk.text
  if (typeof text === 'string') draft.textSize += text.length
  if (chunk.type === 'text-delta' && typeof text === 'string') {
    draft.blocks.set(chunk.index, (draft.blocks.get(chunk.index) || '') + text)
  } else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && typeof text === 'string') {
    draft.blocks.set(chunk.index, text)
  } else if (chunk.type === 'finish') {
    draft.finish = chunk
  } else if (chunk.type === 'usage') {
    draft.usage = chunk
  }
  return draft.chunks.length <= BUFFERED_CHUNKS && draft.textSize <= BUFFERED_TEXT
}

function textOf(draft) {
  return [...draft.blocks.values()].join('\n')
}

function hasTool(chunk) {
  return chunk.type === 'tool-call-delta' ||
    (chunk.type === 'block-start' && chunk.blockType === 'tool-call') ||
    (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') ||
    (chunk.type === 'finish' && chunk.reason?.kind === 'tool-calls')
}

function providerFailure(draft) {
  return draft.finish?.reason?.kind === 'aborted' || draft.finish?.reason?.kind === 'error'
}

function* failure(message, usage, kind = 'error') {
  if (usage) yield usage
  yield { type: 'finish', reason: {
    kind,
    failure: { code: kind === 'aborted' ? 'ABORTED' : 'CONTEXT_ARCHIVE_PROSE_LENGTH', message },
  } }
}

function contextOf(manager, sessionId) {
  const state = manager.getSessionGate(sessionId)
  if (!state.enabled || manager.topicWritePendingFor(sessionId)) return null
  const bounds = proseBounds(manager.rulesById(sessionId))
  return bounds ? { epoch: state.epoch, bounds } : null
}

function targetText(bounds) {
  return bounds.max === null ? '不少于 ' + bounds.min + ' 个汉字' : bounds.min + '–' + bounds.max + ' 个汉字'
}

function repairOptions(options, text, count, bounds) {
  const { tools, toolHistory, ...route } = options
  const target = bounds.max === null
    ? bounds.min + 20
    : Math.floor((bounds.min + bounds.max) / 2)
  const excerpt = JSON.stringify(text.slice(0, DRAFT_EXCERPT))
  const rewrite = [
    '请重写刚才的小说正文。草稿目前有 ' + count + ' 个汉字，正文目标是 ' + targetText(bounds) + '，尽量写到 ' + target + ' 个汉字。',
    '只输出连续的小说正文，保留事件、角色和文风。不要解释、汇报字数或调用工具。以下草稿仅供参考：',
    excerpt,
  ].join('\n')
  return {
    ...route,
    purpose: PROSE_REPAIR_PURPOSE,
    messages: [...options.messages, { role: 'user', content: [{ type: 'text', text: rewrite }] }],
  }
}

export function dshProseText(ctx, manager, agent) {
  const history = manager.textFor(agent, { stableSnapshot: true })
  if (!history || typeof ctx.llm?.stream !== 'function') return history
  const context = contextOf(manager, agent.session.id)
  if (!context) return history
  return history + '\n\n【DSH 正文验字已开启】按本会话规则续写时，直接给出' +
    targetText(context.bounds) + '的小说正文，显示前由插件验字。'
}


/** Attach to the DSH response waterfall, before assistant chunks are published. */
export function attachProseGuard(ctx, manager) {
  ctx.on('llm/stream', async function* (options, next) {
    const sessionId = options?.sessionId
    if (options?.purpose !== undefined || typeof sessionId !== 'string' || !sessionId.trim()) {
      yield* next()
      return
    }
    const intent = intentOf(latestUserText(options.messages))
    const context = intent === 'skip' ? null : contextOf(manager, sessionId)
    if (!context) {
      yield* next()
      return
    }

    const { bounds } = context
    const original = newDraft()
    let passthrough = false
    for await (const chunk of next()) {
      if (passthrough) {
        yield chunk
      } else if (hasTool(chunk)) {
        // Native tool calls still flow through the agent's own dispatch path.
        passthrough = true
        yield* original.chunks
        original.chunks.length = 0
        yield chunk
      } else if (!retain(original, chunk)) {
        yield* failure('小说正文校验超过处理上限。请缩短本轮内容后重试。', original.usage)
        return
      }
    }
    if (passthrough) return
    const text = textOf(original)
    if (intent === 'auto' && !looksLikeProse(text)) {
      yield* original.chunks
      return
    }
    if (providerFailure(original)) {
      if (original.usage) yield original.usage
      yield original.finish
      return
    }
    if (options.signal?.aborted) {
      yield* failure('本轮小说续写已取消。', original.usage, 'aborted')
      return
    }

    const first = validateProse(text, bounds)
    if (first.pass && original.finish?.reason?.kind === 'stop') {
      yield* original.chunks
      return
    }
    const live = contextOf(manager, sessionId)
    if (!live || live.epoch !== context.epoch || live.bounds.min !== bounds.min || live.bounds.max !== bounds.max) {
      yield* original.chunks
      return
    }

    // Calling next() twice would reuse a one-shot prepared provider call.
    const llm = typeof this?.stream === 'function' ? this : ctx.llm
    if (typeof llm?.stream !== 'function') {
      yield* failure('小说正文校验未通过（' + first.hanCount + ' 个汉字）。当前运行环境无法自动补写。', original.usage)
      return
    }
    const repair = newDraft()
    for await (const chunk of llm.stream(repairOptions(options, text, first.hanCount, bounds))) {
      if (hasTool(chunk) || !retain(repair, chunk)) {
        yield* failure('小说正文自动补写未完成，请重试。', repair.usage || original.usage)
        return
      }
    }
    if (providerFailure(repair)) {
      const usage = repair.usage || original.usage
      if (usage) yield usage
      yield repair.finish
      return
    }
    if (options.signal?.aborted) {
      yield* failure('本轮小说续写已取消。', repair.usage || original.usage, 'aborted')
      return
    }
    const revised = validateProse(textOf(repair), bounds)
    if (revised.pass && repair.finish?.reason?.kind === 'stop') {
      yield* repair.chunks
      return
    }
    yield* failure(
      '小说正文校验未通过，补写后为 ' + revised.hanCount + ' 个汉字，规则要求' + targetText(bounds) + '。请重试。',
      repair.usage || original.usage,
    )
  })
}
