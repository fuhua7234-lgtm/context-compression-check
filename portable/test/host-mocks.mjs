import assert from 'node:assert/strict'
import { apply as applyDshGo } from '../../dsh-go-plugin/lib/index.js'
import { apply as applyDsh } from '../adapters/dsh/lib/index.js'

function mockContext() {
  const listeners = new Map()
  const disposers = []
  const actions = new Map()
  const panels = new Map()
  const tailNotes = new Map()
  let contextSource
  const dshGo = {
    on: (id, callback) => actions.set(id, callback),
    panel: (id, panel) => panels.set(id, panel),
    turnNote: (id, subscribe) => tailNotes.set(id, subscribe),
    refresh: () => {},
  }
  const systemPrompt = { context: (source) => {
    contextSource = source
    return () => {}
  } }
  const ctx = {
    on(event, callback) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      const handlers = listeners.get(event)
      handlers.add(callback)
      return () => handlers.delete(callback)
    },
    inject: (services, activate) => activate({ dshGo, systemPrompt }),
    effect(activate) {
      const dispose = activate()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    systemPrompt,
    logger: { warn: () => {} },
  }
  return {
    ctx,
    actions,
    panels,
    tailNotes,
    emit(event, ...args) {
      const handlers = listeners.get(event)
      assert.ok(handlers?.size, `The host registered ${event} listeners`)
      for (const listener of handlers) listener(...args)
    },
    event(id, event, snapshotEvents) {
      this.emit('session/event', { id, snapshotEvents }, event)
    },
    stream(options, initial, repair) {
      const handlers = listeners.get('llm/stream')
      assert.equal(handlers?.size, 1, 'The host registered DSH stream middleware')
      const [middleware] = handlers
      return middleware.call({ stream: repair }, options, () => initial(options))
    },
    digest(id) {
      assert.ok(contextSource, 'The host registered a systemPrompt provider')
      return contextSource.text({ agent: { session: { id } } })
    },
    dispose() {
      for (const dispose of disposers.splice(0).reverse()) dispose()
      listeners.clear()
    },
  }
}

export function mockDshAgent(id, messages = []) {
  const restrictions = new Set()
  const tools = {
    restrict(restriction) {
      restrictions.add(restriction)
      return () => assert.ok(restrictions.delete(restriction), 'A restriction is disposed once')
    },
  }
  return {
    session: { id, deriveMessages: () => messages },
    ctx: { get: (key) => key === 'tools' ? tools : undefined },
    toolRestrictions: () => [...restrictions],
  }
}

export function attachDshMock() {
  const host = mockContext()
  applyDsh(host.ctx)
  return host
}

export function attachDshGoMock() {
  const host = mockContext()
  applyDshGo(host.ctx)
  host.openArchive = (id) => {
    const action = host.actions.get('archive-strip')
    assert.equal(typeof action, 'function', 'Session Info archive action')
    return action({ sessionId: id })
  }
  host.setArchive = (id, enabled) => {
    const action = host.panels.get('archive').actions[enabled ? 'enable' : 'disable']
    assert.equal(typeof action, 'function', 'Explicit session archive action')
    return action({ sessionId: id })
  }
  host.panelState = (id) => {
    let payload
    const dispose = host.panels.get('archive').data({ sessionId: id }, (value) => { payload = value })
    if (typeof dispose === 'function') dispose()
    return payload
  }
  host.subscribeTail = (id, write) => {
    const subscribe = host.tailNotes.get('archive-note')
    assert.equal(typeof subscribe, 'function', 'Session tail-note subscription')
    return subscribe({ sessionId: id }, write)
  }
  return host
}
