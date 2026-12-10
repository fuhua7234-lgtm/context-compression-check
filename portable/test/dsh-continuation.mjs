import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { createManager } from '../lib/core.js'
import { countHan, isStandaloneProseLengthRule, proseBounds } from '../lib/prose.js'
import { mockDshAgent } from './host-mocks.mjs'

const lengthRule = '本会话每轮续写的小说正文写 300–500 个中文汉字。'
const earlyDraft = '她回过身，望向石桥上那盏被雨浸透的灯。远处的水声漫过青石，像谁拖着湿漉漉的衣袖，一步步朝这里走来。\n\n「我去看看。」她低声说，把钥匙塞进袖口，伸手推开木门。'
const scene = [
  earlyDraft,
  '院子里的雨比方才小了，水珠从柿树的叶尖落下，打湿了她的肩头。她没有急着过桥，先在井边蹲下来，把碎瓦底下那封信翻过一面。封口早已裂开，里面却还夹着一片干燥的橘皮，像是有人刚刚从厨房里拿出来的。',
  '门房老周提着笤帚追到檐下，叫她慢一点，说河水已经涨过第二级石阶。她回头请他替自己照看那盏灯，又从竹筐里拿出一小截绳子，把装信的布袋系在手腕上。对岸的人没有出声，只把斗笠往上抬了抬。',
  '她认得那人缝在斗笠边缘的蓝线。小时候过河，他总会给她顺手带一块糖，过后才说那糖是从家里偷偷拿出来的。那年洪水冲走了石桥的栏杆，她也在这个地方等了很久，直到隔壁的婶娘打着伞来，牵她回家吃饭。',
  '她试着向前迈了一步，鞋底立刻碰到了冰凉的水。他从对岸伸出竹竿，隔着雨叫了她的小名。声调和记忆里一样，尾音轻轻往上扬，仿佛两个人只隔了一个没能说完的下午。',
].join('\n\n')

function assistantMessage(text, ...blocks) {
  return { role: 'assistant', content: [{ type: 'text', text }, ...blocks] }
}

const recentFiction = [assistantMessage(scene)]

function recordTopicMessage(manager, id, text) {
  return manager.ingest(id, { type: 'user/message', data: { role: 'user', content: text } })
}

function configure(manager, id, hard = false) {
  manager.setEnabled(id, true)
  manager.setRuleById(id, 'novel-word-count', lengthRule, undefined, hard)
}

function userMessage(text, id, sourceKind = 'user') {
  return { id, role: 'user', source: { kind: sourceKind }, content: [{ type: 'text', text }] }
}

export function testDshContinuationTools(host, root) {
  assert.ok(countHan(scene) >= 300 && countHan(scene) <= 500, 'The baseline predecessor lies inside the saved limits')
  const manager = createManager({ root })
  const agent = mockDshAgent('strict-fiction', recentFiction)
  const other = mockDshAgent('other-fiction', recentFiction)
  for (const id of [agent.session.id, other.session.id]) configure(manager, id)

  let sequence = 0
  const hold = (target, turn, text = '继续') => {
    host.emit('agent/inbox/claimed', { agent: target, turn, message: userMessage(text, 'user-' + (++sequence)) })
  }
  const idle = (target) => host.emit('agent/status', { agent: target, status: 'idle' })
  const assertRestricted = (target) => assert.deepEqual(target.toolRestrictions(), [{ allow: [] }])
  const assertOpen = (target, reason) => assert.deepEqual(target.toolRestrictions(), [], reason)

  hold(agent, 1)
  assertRestricted(agent)
  assertOpen(other, 'Restrictions are scoped to one agent')
  host.emit('agent/status', { agent, status: 'running' })
  assertRestricted(agent)
  hold(agent, 1, '请先打开背景资料再继续。')
  assertOpen(agent, 'A second claim in the same turn releases tools for steering or a multi-input turn')
  hold(agent, 1)
  assertOpen(agent, 'A third claim in the same turn must not reapply the restriction')
  hold(agent, 2)
  assertRestricted(agent)
  host.emit('session/event', agent.session, { type: 'turn/end', seq: 12, data: { turn: 2, reason: { kind: 'completed' } } })
  assertOpen(agent, 'A matching turn end releases the restriction')
  hold(agent, 3)
  assertRestricted(agent)
  idle(agent)
  assertOpen(agent, 'Host idle releases the restriction even without a turn-end event')
  hold(agent, 4)
  assertRestricted(agent)
  host.emit('agent/disposed', { agent })
  assertOpen(agent, 'Agent disposal releases its restriction')

  const freshAgent = mockDshAgent(agent.session.id, recentFiction)
  for (const [turn, text] of [[5, '继续，先查询这份世界观设定。'], [6, '检查小说字数'], [7, '继续处理项目'], [8, '这轮不用验字']]) {
    hold(freshAgent, turn, text)
    assertOpen(freshAgent, text)
    idle(freshAgent)
  }
  const messageWithAttachment = userMessage('继续', 'user-with-attachment')
  messageWithAttachment.content.push({ type: 'image' })
  host.emit('agent/inbox/claimed', { agent: freshAgent, turn: 9, message: messageWithAttachment })
  assertOpen(freshAgent, 'An attachment can require tools even when the visible prompt is bare')
  idle(freshAgent)
  host.emit('agent/inbox/claimed', {
    agent: freshAgent, turn: 10, message: userMessage('继续', 'reminder', 'runtime-context-reminder'),
  })
  assertOpen(freshAgent, 'An injected reminder is not a claimed user continuation')
  idle(freshAgent)

  const noContext = mockDshAgent('no-prior-scene', [
    ...recentFiction,
    assistantMessage('文件已上传，安装状态正常。'),
  ])
  const technical = mockDshAgent('recent-tool-description', [
    assistantMessage('我看了一下目录，下一步会读取配置。'),
  ])
  const technicalWithLength = mockDshAgent('recent-technical-plan', [
    userMessage('请检查项目配置，必要时读取文件。', 'inspect-config'),
    assistantMessage('我看了一下目录，下一步会读取配置。' + scene),
  ])
  const toolPredecessor = mockDshAgent('recent-tool-call', [
    assistantMessage(scene, { type: 'tool-call', id: 'read-scene', name: 'read', arguments: '{}' }),
  ])
  const heading = mockDshAgent('recent-heading', [assistantMessage(earlyDraft + '\n\n## 新的一幕\n\n' + scene.slice(earlyDraft.length))])
  const noRule = mockDshAgent('no-length-rule', recentFiction)
  const disabled = mockDshAgent('disabled-fiction', recentFiction)
  const mixed = mockDshAgent('mixed-rules', recentFiction)
  const compound = mockDshAgent('tool-in-novel-rule', recentFiction)
  const pending = mockDshAgent('pending-writing', recentFiction)
  for (const target of [noContext, technical, technicalWithLength, toolPredecessor, heading, disabled, mixed, pending]) {
    configure(manager, target.session.id, true)
  }
  manager.setEnabled(noRule.session.id, true)
  manager.setEnabled(disabled.session.id, false)
  manager.setRuleById(mixed.session.id, 'format', '每次回复必须包含「交付结论」。', undefined, true)
  manager.setEnabled(compound.session.id, true)
  manager.setRuleById(compound.session.id, 'novel-word-count', '每次续写前先读取角色设定文件。' + lengthRule)
  const compoundRules = manager.rulesById(compound.session.id)
  assert.deepEqual(proseBounds(compoundRules), { min: 300, max: 500 })
  assert.equal(isStandaloneProseLengthRule(compoundRules[0]), false)
  for (let i = 0; i < 5; i++) {
    recordTopicMessage(manager, pending.session.id, '目标：机械臂数据归档，保留录屏、轨迹、标注样本和验收。归档验收记录 ' + i)
    manager.ingest(pending.session.id, { type: 'compaction/end', data: { compactionId: 'topic-' + i } })
  }
  const firstDetour = '计划去冰岛旅行，了解火山观景、雷克雅未克酒店、盐水蓝湖和渡轮。'
  recordTopicMessage(manager, pending.session.id, firstDetour)
  const proposal = manager.topicWritePendingFor(pending.session.id)
  assert.ok(proposal?.id, 'This chat has a genuine unconfirmed topic-write proposal')

  for (const target of [noContext, technical, technicalWithLength, toolPredecessor, heading, noRule, disabled, mixed, compound, pending]) {
    hold(target, 1)
    assertOpen(target, target.session.id)
  }
  assert.deepEqual(manager.topicWritePendingFor(pending.session.id), proposal)
  assert.equal(manager.resolveTopicWrite(pending.session.id, proposal.id, 'write', firstDetour).recorded, true)
  const secondDetour = '继续准备冰岛旅游行程，安排极光、冰川徒步、雪地租车和蓝湖住宿。'
  recordTopicMessage(manager, pending.session.id, secondDetour)
  const secondProposal = manager.topicWritePendingFor(pending.session.id)
  assert.ok(secondProposal?.id)
  assert.equal(manager.resolveTopicWrite(pending.session.id, secondProposal.id, 'write', secondDetour).recorded, true)
  assert.equal(manager.topicWritePendingFor(pending.session.id), null)
  const switchNotice = manager.topicNoticeFor(pending.session.id)
  assert.ok(switchNotice, 'Two approved messages now require a separate topic-switch decision')
  hold(pending, 2)
  assertOpen(pending, 'A primary-topic confirmation can still need tools')
  assert.equal(manager.topicNoticeFor(pending.session.id), switchNotice)
  hold(other, 1, '接着写')
  assertRestricted(other)
  host.dispose()
  assertOpen(other, 'Plugin unload clears all live tool restrictions')
}

function textChunks(text, index = 0) {
  return [
    { type: 'block-start', index, blockType: 'text' },
    { type: 'text-delta', index, text },
    { type: 'block-end', index, block: { type: 'text', text } },
  ]
}

export async function testDshStrictStreaming(host, root) {
  const manager = createManager({ root })
  const strict = 'strict-streamed-fiction'
  const ordinary = 'unrestricted-stream'
  configure(manager, strict)
  manager.setEnabled(ordinary, true)
  const options = (sessionId, text) => ({ sessionId, messages: [userMessage(text, 'latest-user')] })
  const noAuxiliary = () => assert.fail('These steps do not need any auxiliary model request')
  const stop = { type: 'finish', reason: { kind: 'stop' } }
  const tool = { type: 'block-end', index: 1, block: {
    type: 'tool-call', id: 'lookup-1', name: 'lookup', arguments: '{}',
  } }
  const usage = { type: 'usage', usage: { inputTokens: 100, outputTokens: 60 } }
  const toolFinish = { type: 'finish', reason: { kind: 'tool-calls' }, replayState: { opaque: 'unverified' } }
  assert.ok(countHan(earlyDraft) < 300, 'The leaked-draft fixture is deliberately under the strict minimum')
  const incomplete = textChunks(earlyDraft)
  const toolChunks = [
    ...incomplete, { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 1, id: 'lookup-1', name: 'lookup', argumentsDelta: '{}' },
    tool, ...textChunks('尚未验字的正文。', 2), usage, toolFinish,
  ]
  for (const prompt of ['继续', '又过了很久，新的一幕渐渐开始。']) {
    const received = []
    for await (const chunk of host.stream(options(strict, prompt), async function* () { yield* toolChunks }, noAuxiliary)) {
      received.push(chunk)
    }
    assert.deepEqual(received, [
      ...toolChunks.slice(incomplete.length, incomplete.length + 3), usage, { type: 'finish', reason: { kind: 'tool-calls' } },
    ], 'The tool and its usage survive, with no unverified text blocks or stale replay data')
  }

  const draft = textChunks('江'.repeat(350) + '。')
  for (const [id, prompt, expectEarlyText] of [
    [strict, '继续', false], [strict, '这轮不用验字', true], [ordinary, '继续', true],
  ]) {
    let releaseFinish
    const canFinish = new Promise((resolve) => { releaseFinish = resolve })
    const stream = host.stream(options(id, prompt), async function* () {
      yield* draft
      await canFinish
      yield stop
    }, noAuxiliary)[Symbol.asyncIterator]()
    let gotText = false
    const first = (async () => {
      const opening = await stream.next()
      assert.deepEqual(opening.value, draft[0])
      const delta = await stream.next()
      assert.deepEqual(delta.value, draft[1])
      gotText = true
    })()
    try {
      await setImmediate()
      assert.equal(gotText, expectEarlyText, 'Strict streaming waits for validation; other paths emit the first delta')
    } finally {
      releaseFinish()
      await first
      const tail = []
      for await (const chunk of { [Symbol.asyncIterator]: () => stream }) tail.push(chunk)
      assert.deepEqual(tail, [draft[2], stop])
    }
  }
  host.dispose()
}
