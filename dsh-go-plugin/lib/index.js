// dsh-go native plugin: 自动上下文存档、主题画像、主题偏移提醒与开关。
// 存档在 $DSH_HOME/context-archive/<session-id>/，每个会话一个文件夹，追加写入。
import { createManager } from './core.js'

export const name = 'local-context-archive'

const TOGGLE_ID = 'archive-strip'

function fmtBytes(n) {
  const v = Number(n) || 0
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`
  return `${(v / 1024 / 1024).toFixed(2)} MB`
}

function attachBackend(ctx, manager, onTurn) {
  ctx.on('session/event', (session, event) => {
    try {
      onTurn(session?.id, event)
      manager.onEvent(session, event)
    } catch {
      ctx.logger?.warn?.('上下文存档未能处理当前会话事件。')
    }
  })

  const register = (systemPrompt) => {
    if (!systemPrompt || typeof systemPrompt.context !== 'function') return
    ctx.effect(() => systemPrompt.context({
      name: 'dsh:context-archive',
      order: 60,
      // user-role snapshot at the tail of history; unchanged text is deduped by agent-loop
      text: (context) => {
        try { return manager.textFor(context?.agent) } catch { return '' }
      },
    }))
  }

  const sp = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : ctx.systemPrompt
  if (sp) register(sp)
  else if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], (child) => {
      try { register(child.systemPrompt) } catch { /* ignore */ }
    })
  }
}

function turnNotes(manager) {
  const sessions = new Map()
  function forSession(id) {
    let state = sessions.get(id)
    if (!state) {
      state = { turns: new Map(), subscribers: new Set(), current: null }
      sessions.set(id, state)
    }
    return state
  }

  function refresh(id) {
    const state = sessions.get(id)
    if (!state) return
    const active = state.current ?? Array.from(state.turns.keys()).at(-1)
    if (active !== undefined) {
      const enabled = manager.isEnabled(id)
      state.turns.set(active, { text: enabled ? '本会话存档：开' : '本会话存档：关', tone: enabled ? 'good' : 'warn' })
    }
    const notes = Object.fromEntries(state.turns)
    for (const emit of state.subscribers) emit(notes)
  }

  function onEvent(id, event) {
    if (!id || !['turn/start', 'turn/end'].includes(event?.type)) return
    const state = forSession(id)
    const begin = event.type === 'turn/start'
    const turn = event.data?.turn ?? (begin
      ? event.seq
      : state.current ?? event.data?.turnStartSeq ?? event.data?.turnNumber)
    if (!Number.isSafeInteger(turn) || turn < 0) return
    state.current = turn
    refresh(id)
    if (state.turns.size > 100) state.turns.delete(state.turns.keys().next().value)
    if (!begin) state.current = null
  }

  function subscribe(id, emit) {
    if (!id) return () => {}
    const state = forSession(id)
    state.subscribers.add(emit)
    refresh(id)
    return () => state.subscribers.delete(emit)
  }

  return { onEvent, subscribe, refresh }
}

function attachUi(ctx, manager, notes) {
  const g = ctx.dshGo

  function chooseTopic(scope, action) {
    const id = scope?.sessionId
    if (!id) return { toast: '无法识别当前会话。' }
    if (manager.topicWritePendingFor(id)) return { toast: '请先在对话中处理新话题的写入确认。', refresh: true }
    const result = manager.driftById(id, action)
    if (!result?.enabled) return { toast: '先开启本会话的存档。', refresh: true }
    if (!result.driftApplied) {
      return {
        toast: result.pending ? '选择未生效。请查看待确认主题后重试。' : '当前没有待确认的新主题。',
        refresh: true,
      }
    }
    return { toast: action === 'update' ? '已切换主要主题。' : '已保留当前主题。', refresh: true }
  }

  g.on(TOGGLE_ID, (scope) => {
    const id = scope?.sessionId || ''
    if (!id) return { toast: '无法识别当前会话。' }
    const next = manager.toggle(id)
    notes.refresh(id)
    return {
      toast: next ? '本会话存档：已开启' : '本会话存档：已关闭',
      open: 'panel:archive',
    }
  })

  if (typeof g.turnNote === 'function') {
    g.turnNote('archive-note', (scope, emit) => notes.subscribe(scope?.sessionId, emit))
  }

  g.panel('archive', {
    view: () => ({
      type: 'stack',
      title: '对话续航',
      children: [
        { type: 'callout', text: { $: 'data.statusText' }, tone: { $: 'data.statusTone' } },
        { type: 'metric', label: '已确认压缩', value: { $: 'data.countText' }, caption: { $: 'data.thresholdText' } },
        { type: 'callout', text: { $: 'data.topicText' }, tone: 'info' },
        {
          type: 'keyValue',
          items: [
            ['主题画像', { $: 'data.versionText' }],
            ['摘要长度', { $: 'data.memoryText' }],
            ['新话题写入', { $: 'data.writeText' }],
            ['主要主题切换', { $: 'data.driftText' }],
            ['存档大小', { $: 'data.sizeText' }],
            ['存档目录', { $: 'data.folder' }],
          ],
        },
        {
          type: 'actions',
          items: [
            { label: '切换开关', action: 'toggle', style: 'primary' },
            { label: '重建画像', action: 'rebuild' },
            { label: '切换为主要主题', action: 'update' },
            { label: '保留当前主题', action: 'keep' },
          ],
        },
        { type: 'text', text: '压缩次数由宿主确认。消息、会话和手工检查点不计入。', tone: 'muted' },
      ],
    }),
    data: (scope, emit) => {
      const id = scope?.sessionId || ''
      const tick = () => {
        const s = id ? manager.stateById(id) : {}
        const on = !!s.enabled
        const pending = on && !!s.pending
        const writePending = on && s.topicWritePending
        const last = s.lastCompressionAt
          ? new Date(s.lastCompressionAt).toLocaleString('zh-CN', { hour12: false })
          : '还没压缩过'
        emit({
          statusText: on
            ? (writePending ? '新话题写入待确认' : (pending ? '主要主题切换待确认' : '自动存档已开启'))
            : '自动存档已关闭，不写也不注入',
          statusTone: on && !pending && !writePending ? 'good' : 'warn',
          countText: `${s.compressions || 0} 次`,
          thresholdText: `累计 ${s.threshold || 5} 次已确认压缩后生成主题画像`,
          topicText: s.topic
            ? `主要主题：${s.topic}`
            : '主要主题待识别',
          versionText: s.profileVersion ? `v${s.profileVersion}` : '未生成',
          memoryText: `${s.memoryChars || 0} 字`,
          writeText: writePending ? '请在对话中确认是否写入。' : '—',
          driftText: pending && !writePending ? (s.pendingTopic || '近期讨论与主要主题不同，请选择是否切换。') : '—',
          sizeText: `${fmtBytes(s.journalBytes)} · 上次 ${last}`,
          folder: s.folder || '—',
          lastText: last,
        })
      }
      tick()
      const timer = setInterval(tick, 2000)
      if (typeof timer.unref === 'function') timer.unref()
      return () => clearInterval(timer)
    },
    actions: {
      toggle: (scope) => {
        const id = scope?.sessionId
        if (!id) return { toast: '无法识别当前会话。' }
        const next = manager.toggle(id)
        notes.refresh(id)
        return { toast: next ? '本会话存档已开启' : '本会话存档已关闭', refresh: true }
      },
      rebuild: (scope) => {
        const id = scope?.sessionId
        if (!id || !manager.isEnabled(id)) return { toast: '先开启本会话的存档。' }
        manager.rebuildById(id)
        return { toast: '主题画像已重建', refresh: true }
      },
      update: (scope) => chooseTopic(scope, 'update'),
      keep: (scope) => chooseTopic(scope, 'keep'),
      refresh: (scope) => {
        if (!scope?.sessionId) return { toast: '无法识别当前会话。' }
        manager.refreshById(scope.sessionId)
        return { toast: '已重新读取存档', refresh: true }
      },
    },
  })
}

export function apply(ctx) {
  const manager = createManager()
  const notes = turnNotes(manager)
  attachBackend(ctx, manager, notes.onEvent)
  ctx.inject(['dshGo'], (child) => attachUi(child, manager, notes))
}
