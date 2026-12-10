import assert from 'node:assert/strict'
import { apply as applyDshGo } from '../../dsh-go-plugin/lib/index.js'
import { apply as applyDsh } from '../adapters/dsh/lib/index.js'

function mockContext() {
  const sessionListeners = new Map()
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
    on: (event, callback) => sessionListeners.set(event, callback),
    inject: (services, activate) => activate({ dshGo, systemPrompt }),
    effect: (activate) => activate(),
    systemPrompt,
    logger: { warn: () => {} },
  }
  return {
    ctx,
    actions,
    panels,
    tailNotes,
    event(id, event, snapshotEvents) {
      const listener = sessionListeners.get('session/event')
      assert.equal(typeof listener, 'function')
      return listener({ id, snapshotEvents }, event)
    },
    stream(options, initial, repair) {
      const middleware = sessionListeners.get('llm/stream')
      assert.equal(typeof middleware, 'function', 'The host registered DSH stream middleware')
      return middleware.call({ stream: repair }, options, () => initial(options))
    },
    digest(id) {
      assert.ok(contextSource, 'The host registered a systemPrompt provider')
      return contextSource.text({ agent: { session: { id } } })
    },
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
