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
      title: '上下文存档',
      children: [
        { type: 'callout', text: { $: 'data.statusText' }, tone: { $: 'data.statusTone' } },
        { type: 'metric', label: '检测到的压缩', value: { $: 'data.countText' }, caption: { $: 'data.thresholdText' } },
        { type: 'callout', text: { $: 'data.topicText' }, tone: 'info' },
        {
          type: 'keyValue',
          items: [
            ['主题画像', { $: 'data.versionText' }],
            ['摘要长度', { $: 'data.memoryText' }],
            ['主题偏移', { $: 'data.driftText' }],
            ['存档大小', { $: 'data.sizeText' }],
            ['存档目录', { $: 'data.folder' }],
          ],
        },
        {
          type: 'actions',
          items: [
            { label: '切换开关', action: 'toggle', style: 'primary' },
            { label: '重建画像', action: 'rebuild' },
            { label: '更新画像', action: 'update' },
            { label: '保留旧画像', action: 'keep' },
          ],
        },
        { type: 'text', text: '满 5 次压缩后自动生成主题画像；检测到主题偏移会先问你，再决定是否覆盖。', tone: 'muted' },
      ],
    }),
    data: (scope, emit) => {
      const id = scope?.sessionId || ''
      const tick = () => {
        const s = id ? manager.stateById(id) : {}
        const on = manager.isEnabled(id)
        const pending = !!s.pending
        const last = s.lastCompressionAt
          ? new Date(s.lastCompressionAt).toLocaleString('zh-CN', { hour12: false })
          : '还没压缩过'
        emit({
          statusText: on
            ? (pending ? '自动存档已开启 · 检测到主题偏移，等你确认' : '自动存档已开启')
            : '自动存档已关闭，不写也不注入',
          statusTone: on ? (pending ? 'warn' : 'good') : 'warn',
          countText: `${s.compressions || 0} 次`,
          thresholdText: `满 ${s.threshold || 5} 次生成主题画像`,
          topicText: s.topic
            ? `主题 v${s.profileVersion}：${s.topic}`
            : `还没满 ${s.threshold || 5} 次；当前用原文摘要`,
          versionText: s.profileVersion ? `v${s.profileVersion}` : '未生成',
          memoryText: `${s.memoryChars || 0} 字`,
          driftText: pending
            ? `待确认（重合度 ${Math.round((s.driftScore || 0) * 100)}%）`
            : '未检测到',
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
      update: (scope) => {
        const id = scope?.sessionId
        if (!id || !manager.stateById(id)?.pending) return { toast: '当前没有待确认的主题偏移。' }
        manager.driftById(id, 'update')
        return { toast: '已按新主题更新画像', refresh: true }
      },
      keep: (scope) => {
        const id = scope?.sessionId
        if (!id || !manager.stateById(id)?.pending) return { toast: '当前没有待确认的主题偏移。' }
        manager.driftById(id, 'keep')
        return { toast: '保留旧画像，6 小时内不再提醒', refresh: true }
      },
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
