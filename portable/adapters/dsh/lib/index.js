// Headless DSH adapter: archive on every session event, inject the digest via systemPrompt.
// Toggle with: context-archive toggle --session ID
import { createManager } from './core.js'
import { attachProseGuard, dshProseText } from './prose-guard.js'

export const name = 'local-context-archive-dsh'

export function apply(ctx) {
  const manager = createManager()
  attachProseGuard(ctx, manager)

  ctx.on('session/event', (session, event) => {
    try {
      manager.onEvent(session, event)
    } catch {
      ctx.logger?.warn?.('上下文存档未能处理当前会话事件。')
    }
  })

  ctx.inject(['systemPrompt'], (ctx) => {
    ctx.systemPrompt.context({
      name: 'dsh:context-archive',
      order: 60,
      text: (context) => dshProseText(ctx, manager, context?.agent),
    })
  })
}
