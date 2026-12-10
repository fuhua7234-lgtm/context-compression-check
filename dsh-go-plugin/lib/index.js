// dsh-go native plugin: 自动上下文存档、主题画像、主题偏移提醒与开关。
// 存档在 $DSH_HOME/context-archive/<session-id>/，每个会话一个文件夹，追加写入。
import { createManager } from './core.js'
import { attachProseGuard, dshProseText } from './prose-guard.js'

export const name = 'local-context-archive'

const INFO_ACTION_ID = 'archive-strip'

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

  const register = (scope, systemPrompt) => {
    if (!systemPrompt || typeof systemPrompt.context !== 'function') return
    const install = () => systemPrompt.context({
      name: 'dsh:context-archive',
      order: 60,
      // The host deduplicates unchanged user-role snapshots.
      text: (context) => {
        try { return dshProseText(manager, context?.agent) } catch { return '' }
      },
    })
    if (typeof scope.effect === 'function') scope.effect(install)
    else install()
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], (child) => register(child, child.systemPrompt))
  } else {
    const systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : ctx.systemPrompt
    register(ctx, systemPrompt)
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

function sessionIdOf(scope) {
  const id = scope?.sessionId
  return typeof id === 'string' && id.trim() ? id : ''
}

function canRebuild(state) {
  return state.enabled && state.profileReady && state.events > 0 &&
    state.compressions >= state.threshold && !state.pending && !state.topicWritePending
}

function archivePanelData(state) {
  const on = state.enabled
  const hasRecords = state.events > 0
  const writePending = on && state.topicWritePending
  const switchPending = on && state.pending && !writePending
  const statusText = on
    ? '本会话存档已开启' + (writePending ? ' · 新话题写入待确认' : switchPending ? ' · 主要主题切换待确认' : '')
    : '本会话存档已关闭'
  const statusTone = writePending || switchPending ? 'warn' : on ? 'good' : 'info'
  const countText = `${state.compressions || 0} 次`
  const thresholdText = `累计 ${state.threshold || 5} 次已确认压缩后生成主题画像`
  const topicText = state.topic ? `主要主题：${state.topic}` : '主要主题待识别'
  const versionText = state.profileVersion ? `v${state.profileVersion}` : '未生成'
  const memoryText = `${state.memoryChars || 0} 字`
  const lastText = state.lastCompressionAt
    ? new Date(state.lastCompressionAt).toLocaleString('zh-CN', { hour12: false })
    : '还没压缩过'
  const writeText = writePending ? '请在对话中确认是写入这条新话题消息，还是跳过。' : '—'
  const driftText = switchPending
    ? state.pendingTopic || '近期讨论与主要主题不同，请选择是否切换。'
    : '—'
  const sizeText = fmtBytes(state.journalBytes)
  const folder = hasRecords ? state.folder : '—'
  const guidance = on
    ? '只记录本会话开启后的新消息。关闭后暂停记录和摘要回填。'
    : hasRecords
      ? '关闭期间暂停记录和摘要回填。重新开启后从新消息继续，已保存的记录仍可查。'
      : '开启后，从下一条新消息开始记录。此设置仅适用于当前会话。'

  const children = [
    { type: 'callout', text: statusText, tone: statusTone },
    { type: 'text', text: guidance },
    { type: 'actions', items: [on
      ? { label: '关闭本会话存档', action: 'disable' }
      : { label: '开启本会话存档', action: 'enable', style: 'primary' }] },
  ]
  if (writePending) {
    children.push({ type: 'callout', text: writeText, tone: 'warn' })
  }
  if (switchPending) {
    children.push(
      { type: 'callout', text: state.pendingTopic ? `待确认的主要主题：${driftText}` : driftText, tone: 'warn' },
      { type: 'actions', items: [
        { label: '切换为主要主题', action: 'update', style: 'primary' },
        { label: '保留当前主题', action: 'keep' },
      ] },
    )
  }
  if (on || hasRecords) {
    const details = [
      ['主题画像', versionText],
      ['摘要长度', memoryText],
      ['存档日志大小', sizeText],
      ['最近确认压缩', lastText],
    ]
    if (folder !== '—') details.push(['存档目录', folder])
    children.push(
      { type: 'metric', label: '已确认压缩', value: countText, caption: thresholdText },
      { type: 'callout', text: topicText, tone: 'info' },
      { type: 'keyValue', items: details },
    )
  }
  if (on) {
    children.push({ type: 'text', text: '要持续写长文，可以在聊天里说明每次字数，并确认保存为本会话规则。', tone: 'muted' })
  }
  if (canRebuild(state)) {
    children.push({ type: 'actions', items: [{ label: '重建画像', action: 'rebuild' }] })
  }

  return {
    statusText, statusTone, countText, thresholdText, topicText, versionText, memoryText,
    writeText, driftText, sizeText, folder, lastText, children,
  }
}

function attachUi(ctx, manager, notes) {
  const g = ctx.dshGo
  const noSession = '请先打开一个会话，再查看本会话存档。'

  function setArchiveEnabled(scope, enabled) {
    const id = sessionIdOf(scope)
    if (!id) return { toast: noSession }
    manager.setEnabled(id, enabled)
    notes.refresh(id)
    return {
      toast: enabled ? '本会话存档已开启，从新消息开始记录。' : '本会话存档已关闭，已保存的记录保留。',
      refresh: true,
    }
  }

  function chooseTopic(scope, action) {
    const id = sessionIdOf(scope)
    if (!id) return { toast: noSession }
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

  g.on(INFO_ACTION_ID, (scope) => sessionIdOf(scope) ? { open: 'panel:archive' } : { toast: noSession })

  if (typeof g.turnNote === 'function') {
    g.turnNote('archive-note', (scope, emit) => notes.subscribe(sessionIdOf(scope), emit))
  }

  g.panel('archive', {
    view: (scope) => ({
      type: 'stack',
      title: '对话续航',
      children: sessionIdOf(scope)
        ? { $: 'data.children' }
        : [{ type: 'callout', text: noSession, tone: 'info' }],
    }),
    data: (scope, emit) => {
      const id = sessionIdOf(scope)
      if (!id) {
        emit({ statusText: noSession, countText: '0 次' })
        return
      }
      const tick = () => emit(archivePanelData(manager.stateById(id)))
      tick()
      const timer = setInterval(tick, 2000)
      if (typeof timer.unref === 'function') timer.unref()
      return () => clearInterval(timer)
    },
    actions: {
      enable: (scope) => setArchiveEnabled(scope, true),
      disable: (scope) => setArchiveEnabled(scope, false),
      rebuild: (scope) => {
        const id = sessionIdOf(scope)
        if (!id) return { toast: noSession }
        const before = manager.stateById(id)
        if (!canRebuild(before)) {
          return { toast: '生成主题画像并处理待确认事项后，可以重建画像。', refresh: true }
        }
        const result = manager.rebuildById(id)
        return {
          toast: result.profileVersion > before.profileVersion ? '主题画像已重建。' : '主题画像未更新，请查看当前存档状态。',
          refresh: true,
        }
      },
      update: (scope) => chooseTopic(scope, 'update'),
      keep: (scope) => chooseTopic(scope, 'keep'),
      refresh: (scope) => {
        const id = sessionIdOf(scope)
        if (!id) return { toast: noSession }
        manager.refreshById(id)
        return { toast: '已重新读取存档。', refresh: true }
      },
    },
  })
}

export function apply(ctx) {
  const manager = createManager()
  const notes = turnNotes(manager)
  attachBackend(ctx, manager, notes.onEvent)
  attachProseGuard(ctx, manager)
  ctx.inject(['dshGo'], (child) => attachUi(child, manager, notes))
}
