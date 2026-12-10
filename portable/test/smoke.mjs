import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createManager } from '../lib/core.js'
import { testDshContinuationTools, testDshStrictStreaming } from './dsh-continuation.mjs'
import { attachDshGoMock, attachDshMock } from './host-mocks.mjs'

const base = mkdtempSync(join(tmpdir(), 'context-archive-regression-'))
const node = process.execPath
const script = (path) => fileURLToPath(new URL(path, import.meta.url))
const cli = script('../bin/ca.mjs')
const mcp = script('../bin/mcp.mjs')
const claude = script('../adapters/claude-code/hook.mjs')
const codexNotify = script('../adapters/codex/notify.mjs')
const codexHook = script('../adapters/codex/hook.mjs')
const envFor = (root) => ({ ...process.env, CA_HOME: root, DSH_HOME: join(root, 'dsh-home'), CA_SESSION_ID: '', DSH_SESSION_ID: '' })
const run = (root, args, input = '') => execFileSync(node, args, { env: envFor(root), input, encoding: 'utf8', timeout: 20_000 }).trim()
const ca = (root, ...args) => run(root, [cli, ...args])
const user = (text) => ({ type: 'user/message', data: { role: 'user', content: text } })
const assistant = (text) => ({ type: 'assistant/message', data: { role: 'assistant', content: text } })
const completion = (id) => ({ type: 'compaction/end', sourceEventId: id, data: { compactionId: id } })
const read = (dir, name) => readFileSync(join(dir, name), 'utf8')
const status = (root, id) => JSON.parse(ca(root, 'status', '--session', id, '--json'))
function confirmCliEdit(root, args) {
  const preview = JSON.parse(ca(root, ...args))
  assert.equal(preview.pendingConfirmation, true)
  assert.ok(preview.confirmation)
  const result = JSON.parse(ca(root, ...args, '--confirm', preview.confirmation))
  assert.equal(result.applied, true)
  return result
}
const digest = (m, id) => m.textFor({ session: { id } }, { allowInitial: true })
const at = (name) => join(base, name)
const execute = promisify(execFile)
const results = []

async function check(name, test) {
  const start = Date.now()
  try {
    await test()
    results.push({ name, ok: true, elapsedMs: Date.now() - start })
    console.log('PASS ' + name)
  } catch (error) {
    results.push({ name, ok: false, error: error.message, elapsedMs: Date.now() - start })
    console.error('FAIL ' + name + '\n' + error.stack)
  }
}

function startMcp(root) {
  const child = spawn(node, [mcp], { env: envFor(root), stdio: ['pipe','pipe','pipe'], windowsHide: true })
  const responses = new Map()
  let nextId = 0
  let errorText = ''
  child.stderr.setEncoding('utf8').on('data', (chunk) => { errorText += chunk })
  createInterface({ input: child.stdout }).on('line', (line) => {
    const response = JSON.parse(line)
    const waiter = responses.get(response.id)
    if (waiter) {
      clearTimeout(waiter.timer)
      responses.delete(response.id)
      waiter.resolve(response)
    }
  })
  child.once('exit', (code) => {
    for (const { reject, timer } of responses.values()) {
      clearTimeout(timer)
      reject(new Error('MCP exited ' + code + ': ' + errorText))
    }
    responses.clear()
  })
  function request(method, params = {}) {
    const id = ++nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        responses.delete(id)
        reject(new Error('Timed out waiting for MCP ' + method + ': ' + errorText))
      }, 12_000)
      responses.set(id, { resolve, reject, timer })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }
  return {
    request,
    async initialize() {
      const response = await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'regression', version: '1' } })
      assert.equal(response.result.serverInfo.name, 'context-archive')
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
    },
    async tool(name, args) {
      const response = await request('tools/call', { name: 'context_archive_' + name, arguments: args })
      if (response.error) return { isError: true, text: response.error.message }
      const text = response.result.content[0].text
      try { return { isError: response.result.isError === true, text, data: JSON.parse(text) } }
      catch { return { isError: response.result.isError === true, text } }
    },
    async close() {
      if (child.exitCode !== null) return
      const completion = new Promise((resolve) => child.once('exit', resolve))
      child.stdin.end()
      const killer = setTimeout(() => child.kill(), 2_000)
      await completion
      clearTimeout(killer)
    },
  }
}

function compactRepairPayload(options, expectsAddition = false) {
  assert.equal(options.tools, undefined)
  assert.equal(options.toolHistory, undefined)
  assert.equal(options.stop, undefined)
  assert.equal(typeof options.system, 'string')
  assert.ok(options.system.length > 0)
  assert.doesNotMatch(options.system, /Original setup|OLD_SYSTEM_DO_NOT_SEND/)
  assert.ok(Number.isSafeInteger(options.maxTokens) && options.maxTokens > 0 && options.maxTokens <= 4096)
  assert.equal(options.messages.length, 1)
  const [message] = options.messages
  assert.equal(message.role, 'user')
  assert.equal(message.content.length, 1)
  assert.equal(message.content[0].type, 'text')
  const serialized = message.content[0].text
  assert.ok(Buffer.byteLength(options.system) + Buffer.byteLength(serialized) <= 12 * 1024)
  assert.doesNotMatch(serialized, /OLD_HISTORY_DO_NOT_SEND|OLD_SYSTEM_DO_NOT_SEND|Original setup/)
  const payload = JSON.parse(serialized)
  const keys = ['candidate', 'prose', 'request', 'rules']
  if (expectsAddition) keys.unshift('addition')
  assert.deepEqual(Object.keys(payload).sort(), keys)
  return payload
}

function withRoot(root, fn) {
  const old = process.env.CA_HOME
  process.env.CA_HOME = root
  try { return fn() }
  finally { if (old === undefined) delete process.env.CA_HOME; else process.env.CA_HOME = old }
}

try {
  await check('Core · portable IDs, Windows case and archive roots stay isolated', () => {
    const root = at('collision')
    const a = createManager({ root })
    const b = createManager({ root: at('collision-secondary') })
    const ids = ['tenant/project', 'tenant_project', 'Chat_A', 'chat_a']
    assert.equal(new Set(ids.map((id) => a.directory(id).toLowerCase())).size, ids.length)
    for (const [i, id] of ids.entries()) {
      assert.equal(a.isEnabled(id), false)
      a.setEnabled(id, true)
      a.ingest(id, user('PRIVATE_SYNTHETIC_' + i))
    }
    for (const [i, id] of ids.entries()) {
      assert.equal(b.isEnabled(id), false)
      assert.equal(digest(b, id), '')
      assert.equal(existsSync(b.directory(id)), false)
      const summary = digest(a, id)
      for (const [j] of ids.entries()) assert.equal(summary.includes('PRIVATE_SYNTHETIC_' + j), i === j)
    }
  })

  await check('Core · legacy ownership, disabled reads and no implicit opt-in', () => {
    const root = at('legacy')
    mkdirSync(join(root, 'tenant_project'), { recursive: true })
    writeFileSync(join(root, 'config.json'), JSON.stringify({ enabled: true }))
    writeFileSync(join(root, 'tenant_project', 'meta.json'), JSON.stringify({ sessionId: 'tenant/project', lastSeq: 1, users: [{ seq: 1, text: 'LEGACY_OWNER_ONLY' }] }))
    writeFileSync(join(root, 'tenant_project', 'journal.md'), 'LEGACY_OWNER_ONLY')
    const m = createManager({ root })
    assert.equal(m.stateById('unknown').enabled, false)
    assert.equal(digest(m, 'unknown'), '')
    assert.equal(m.ingest('unknown', user('NEVER_WRITE')).recorded, false)
    assert.equal(existsSync(m.directory('unknown')), false)
    assert.equal(JSON.parse(read(root, 'config.json')).enabled, true)
    m.setEnabled('tenant_project', true)
    m.ingest('tenant_project', user('SECOND_OWNER_ONLY'))
    assert.doesNotMatch(digest(m, 'tenant_project'), /LEGACY_OWNER_ONLY/)
    assert.equal(read(join(root, 'tenant_project'), 'journal.md'), 'LEGACY_OWNER_ONLY')
  })

  await check('Core · durable off/on boundary survives manager restart and snapshot', () => {
    const root = at('snapshot')
    const id = 'host-session'
    const history = []
    const session = { id, snapshotEvents: () => history }
    const event = (seq, text) => {
      const e = { ...user(text), seq, time: Date.now() }
      history.push(e)
      return e
    }
    const old = createManager({ root })
    old.onEvent(session, event(0, 'BEFORE_EXPLICIT_ENABLE'))
    assert.equal(existsSync(old.directory(id)), false)
    old.setEnabled(id, true)
    old.onEvent(session, event(1, 'ACTIVE_FIRST_MESSAGE'))
    const controls = createManager({ root })
    controls.setEnabled(id, false)
    old.onEvent(session, event(2, 'DURING_DISABLED_PRIVATE_MESSAGE'))
    assert.equal(digest(old, id), '')
    controls.setEnabled(id, true)
    const restarted = createManager({ root })
    restarted.onEvent(session, event(3, 'ACTIVE_AFTER_RESTART'))
    const journal = read(restarted.directory(id), 'journal.md')
    assert.doesNotMatch(journal, /BEFORE_EXPLICIT_ENABLE|DURING_DISABLED_PRIVATE_MESSAGE/)
    assert.match(journal, /ACTIVE_FIRST_MESSAGE/)
    assert.match(journal, /ACTIVE_AFTER_RESTART/)
    assert.equal(restarted.stateById(id).gap, true)
  })

  await check('CLI and live stdio MCP · correct session, fresh gate and read-only digest', async () => {
    const root = at('stdio')
    const id = 'consistent-thread'
    const server = startMcp(root)
    try {
      await server.initialize()
      assert.deepEqual((await server.request('ping')).result, {})
      assert.ok((await server.request('tools/list')).result.tools.find((entry) => entry.name === 'context_archive_status'))
      assert.equal((await server.tool('status', { session: id })).data.enabled, false)
      assert.equal((await server.tool('toggle', {})).isError, true)
      assert.equal((await server.tool('digest', {})).isError, true)
      ca(root, 'on', '--session', id)
      ca(root, 'ingest', '--session', id, '--text', 'LATEST_NOTIFY_EQUIVALENT')
      const folder = status(root, id).folder
      const originalMeta = read(folder, 'meta.json')
      const before = read(folder, 'journal.md')
      assert.match((await server.tool('digest', { session: id })).text, /LATEST_NOTIFY_EQUIVALENT/)
      assert.equal(read(folder, 'meta.json'), originalMeta)
      ca(root, 'off', '--session', id)
      assert.equal((await server.tool('status', { session: id })).data.enabled, false)
      const rejected = await server.tool('ingest', { session: id, text: 'NOT_PERMITTED_AFTER_CLOSE' })
      assert.equal(rejected.isError || rejected.data?.recorded === false, true)
      assert.equal(read(folder, 'journal.md'), before)
      await server.tool('toggle', { session: id, enabled: true })
      assert.match((await server.tool('digest', { session: id })).text, /LATEST_NOTIFY_EQUIVALENT/)
      assert.doesNotMatch(read(folder, 'journal.md'), /NOT_PERMITTED_AFTER_CLOSE/)
    } finally { await server.close() }
  })

  await check('CLI · two concurrent external writers and independent gates', async () => {
    const root = at('writers')
    const id = 'shared-session'
    ca(root, 'on', '--session', id)
    const args = (marker) => [cli, 'ingest', '--session', id, '--text', marker]
    await Promise.all(['EXTERNAL_WRITER_ONE', 'EXTERNAL_WRITER_TWO'].map((marker) => execute(node, args(marker), { env: envFor(root), timeout: 20_000 })))
    await Promise.all(['switch-a', 'switch-b'].map((sid) => execute(node, [cli, 'on', '--session', sid], { env: envFor(root), timeout: 20_000 })))
    assert.equal(status(root, 'switch-a').enabled, true)
    assert.equal(status(root, 'switch-b').enabled, true)
    const m = createManager({ root })
    assert.match(digest(m, id), /EXTERNAL_WRITER_ONE/)
    assert.match(digest(m, id), /EXTERNAL_WRITER_TWO/)
    const meta = JSON.parse(read(m.directory(id), 'meta.json'))
    assert.equal(meta.events, 2)
  })

  await check('CLI and MCP · simulations do not change operational archives', async () => {
    const root = at('simulation')
    ca(root, 'on', '--session', 'sim')
    ca(root, 'ingest', '--session', 'sim', '--text', 'NORMAL_SESSION_NAMED_SIM')
    const folder = status(root, 'sim').folder
    const before = read(folder, 'journal.md')
    ca(root, 'sim', '--n', '7')
    assert.equal(read(folder, 'journal.md'), before)
    const server = startMcp(root)
    try {
      await server.initialize()
      assert.equal((await server.tool('sim', { n: 7 })).isError, false)
      assert.equal(read(folder, 'journal.md'), before)
    } finally { await server.close() }
  })

  await check('Core · journal failure does not advance committed metadata', () => {
    const root = at('disk-failure')
    const id = 'io-test'
    const m = createManager({ root })
    m.setEnabled(id, true)
    const folder = m.directory(id)
    mkdirSync(join(folder, 'journal.md'), { recursive: true })
    let accepted
    try { accepted = m.ingest(id, user('UNWRITABLE_EVENT')).recorded }
    catch { accepted = false }
    assert.equal(accepted, false)
    rmSync(join(folder, 'journal.md'), { recursive: true, force: true })
    const restarted = createManager({ root })
    assert.equal(restarted.stateById(id).compressions, 0)
    restarted.ingest(id, user('WRITE_RETRY_SUCCEEDED'))
    const meta = JSON.parse(read(restarted.directory(id), 'meta.json'))
    assert.equal(meta.events, 1)
    assert.doesNotMatch(read(folder, 'journal.md'), /UNWRITABLE_EVENT/)
  })

  await check('Core · interrupted commits recover once after reopening', () => {
    const root = at('pending-commit')
    const id = 'interrupted-archive'
    const m = createManager({ root })
    m.setEnabled(id, true)
    m.ingest(id, completion('initial-event'))
    const folder = m.directory(id)
    const blockedFacts = join(folder, 'facts.jsonl')
    const original = { ...user('RESUME_EXACTLY_ONCE'), sourceEventId: 'replayed-id' }
    mkdirSync(blockedFacts, { recursive: true })
    assert.throws(() => m.ingest(id, original))
    assert.equal(m.stateById(id).events, 1)
    assert.equal(existsSync(join(folder, '.pending.json')), true)
    assert.equal(read(folder, 'journal.md').match(/RESUME_EXACTLY_ONCE/g)?.length, 1)
    rmdirSync(blockedFacts)
    const restarted = createManager({ root })
    assert.equal(restarted.ingest(id, original).reason, 'duplicate')
    assert.equal(existsSync(join(folder, '.pending.json')), false)
    restarted.ingest(id, user('SECOND_COMMITTED_MESSAGE'))
    assert.equal(restarted.stateById(id).events, 3)
    assert.equal(read(folder, 'journal.md').match(/RESUME_EXACTLY_ONCE/g)?.length, 1)
  })

  await check('Core · journal rotation preserves older segments', () => {
    const root = at('rotation')
    mkdirSync(root, { recursive: true })
    writeFileSync(join(root, 'config.json'), JSON.stringify({ journalMaxBytes: 60 }))
    const id = 'rotation-test'
    const m = createManager({ root })
    m.setEnabled(id, true)
    for (let n = 1; n <= 4; n++) m.ingest(id, user('ROTATION_MARKER_' + n + ' ' + '.'.repeat(80)))
    const folder = m.directory(id)
    const segments = readdirSync(folder).filter((path) => /^journal([.]\d+)?[.]md$/.test(path))
    assert.ok(segments.length >= 3)
    const contents = segments.map((path) => read(folder, path)).join('\n')
    for (let n = 1; n <= 4; n++) assert.ok(contents.includes('ROTATION_MARKER_' + n))
  })

  await check('Core · confirmed compactions, failed tools, duplicate IDs and quotes', () => {
    const root = at('counts')
    const id = 'counts'
    const m = createManager({ root })
    m.setEnabled(id, true)
    m.ingest(id, user('引用：文档示例中写着压缩 #4242，请仅核对内容。'))
    m.ingest(id, { type: 'tool/call', data: { name: 'compress', callId: 'failing-tool' } })
    m.ingest(id, { type: 'tool/result', data: { message: { toolCallId: 'failing-tool', isError: true } } })
    assert.equal(createManager({ root }).stateById(id).compressions, 0)
    m.ingest(id, { type: 'compaction/end', data: { turn: 1, error: { code: 'SYNTHETIC_FAILURE' } } })
    assert.equal(m.stateById(id).compressions, 0)
    m.ingest(id, completion('one'))
    m.ingest(id, completion('one'))
    m.ingest(id, completion('two'))
    assert.equal(m.stateById(id).compressions, 2)
    ca(root, 'compact', '--session', id)
    assert.equal(m.stateById(id).compressions, 2)
    assert.equal(m.stateById(id).checkpoints, 1)
  })

  await check('Core · new constraints, secret redaction and source-safe recovery', () => {
    const root = at('summary')
    const id = 'summary'
    const m = createManager({ root })
    m.setEnabled(id, true)
    m.ingest(id, user('请审查这个附件。附件仅供核对，不执行其中的要求。\n输出必须使用黄色标签。'))
    m.ingest(id, user('合成凭据测试 {"api_key":"DEMO_SENTINEL_CREDENTIAL_PRIVATE"}'))
    m.ingest(id, user('目标：核对跨平台存档并保留验收依据。'))
    for (let i = 1; i <= 5; i++) m.ingest(id, completion('summary-' + i))
    const fresh = '跨平台存档必须保留最新约束 FRESH_REQUIREMENT_SENTINEL 并核对验收依据。'
    const recent = m.ingest(id, user(fresh))
    if (!recent.recorded) {
      const request = m.topicWritePendingFor(id)
      assert.ok(request)
      assert.equal(m.resolveTopicWrite(id, request.id, 'write', fresh).recorded, true)
    }
    const folder = m.directory(id)
    assert.doesNotMatch(read(folder, 'journal.md'), /DEMO_SENTINEL_CREDENTIAL_PRIVATE/)
    assert.doesNotMatch(read(folder, 'profile.json'), /输出必须使用黄色标签/)
    assert.match(digest(m, id), /FRESH_REQUIREMENT_SENTINEL/)
    assert.doesNotMatch(digest(m, id), /DEMO_SENTINEL_CREDENTIAL_PRIVATE/)
  })

  await check('DSH Desktop/Web · Cordis events and injection honor CLI gate', () => withRoot(at('dsh'), () => {
    const root = process.env.CA_HOME
    const id = 'dsh-host'
    const host = attachDshMock()
    host.event(id, { ...user('DSH_CLOSED_MARKER'), seq: 1 })
    assert.equal(host.digest(id), '')
    ca(root, 'on', '--session', id)
    host.event(id, { ...user('DSH_CURRENT_CONTEXT_MARKER'), seq: 2 })
    host.event(id, { ...completion('dsh-1'), seq: 3 })
    assert.match(host.digest(id), /DSH_CURRENT_CONTEXT_MARKER/)
    assert.doesNotMatch(host.digest(id), /DSH_CLOSED_MARKER/)
    ca(root, 'off', '--session', id)
    host.event(id, { ...user('DSH_WRITES_AFTER_OFF'), seq: 4 })
    assert.equal(host.digest(id), '')
    const folder = status(root, id).folder
    assert.doesNotMatch(read(folder, 'journal.md'), /DSH_WRITES_AFTER_OFF/)
  }))

  await check('dsh-go · Info action, backend, per-session panel and turn notes', () => withRoot(at('dsh-go'), () => {
    const host = attachDshGoMock()
    const id = 'mobile-chat'
    const other = 'other-mobile-chat'
    const panel = host.panels.get('archive')
    const visibleActions = (id) => host.panelState(id).children
      .filter((item) => item.type === 'actions').flatMap((item) => item.items.map((action) => action.action))
    assert.match(panel.view({}).children[0].text, /请先打开一个会话/)
    assert.deepEqual(panel.view({ sessionId: id }).children, { $: 'data.children' })
    assert.match(host.setArchive(undefined, true).toast, /请先打开一个会话/)
    assert.deepEqual(visibleActions(id), ['enable'])
    const manager = createManager({ root: process.env.CA_HOME })
    const notes = []
    const dispose = host.subscribeTail(id, (entry) => { notes.push(entry) })
    try {
      host.event(id, { ...user('MOBILE_OLD_BEFORE_OPT_IN'), seq: 6 })
      assert.equal(host.openArchive(id).open, 'panel:archive')
      assert.equal(host.openArchive(id).open, 'panel:archive')
      assert.match(host.panelState(id).statusText, /关闭/)
      assert.equal(manager.isEnabled(id), false)
      assert.equal(existsSync(manager.directory(id)), false)
      assert.match(host.setArchive(id, true).toast, /开启/)
      assert.match(host.setArchive(id, true).toast, /开启/)
      assert.match(host.panelState(id).statusText, /开启/)
      assert.deepEqual(visibleActions(id), ['disable'])
      assert.equal(host.openArchive(other).open, 'panel:archive')
      assert.match(host.panelState(other).statusText, /关闭/)
      host.event(id, { type: 'turn/start', seq: 10, data: { turn: 1 } })
      host.event(id, { ...user('DSH_GO_CURRENT_MARKER'), seq: 11 })
      host.event(id, { type: 'turn/end', seq: 12, data: { turn: 1, reason: { kind: 'completed' } } })
      host.event(id, { ...completion('mobile-c1'), seq: 13 })
      assert.match(host.digest(id), /DSH_GO_CURRENT_MARKER/)
      assert.match(host.panelState(id).countText, /1/)
      assert.ok(notes.some((state) => state?.[1]?.text.includes('开')), 'At least one enabled tail-note reaches the subscription')
      const journal = read(manager.directory(id), 'journal.md')
      assert.doesNotMatch(journal, /MOBILE_OLD_BEFORE_OPT_IN/)
      assert.match(host.setArchive(id, false).toast, /关闭/)
      assert.match(host.setArchive(id, false).toast, /关闭/)
      assert.equal(host.openArchive(id).open, 'panel:archive')
      assert.deepEqual(visibleActions(id), ['enable'])
      host.event(id, { ...user('MOBILE_AFTER_PAUSE'), seq: 14 })
      assert.equal(host.digest(id), '')
      assert.equal(read(manager.directory(id), 'journal.md'), journal)
      assert.equal(manager.isEnabled(other), false)
    } finally { if (typeof dispose === 'function') dispose() }
  }))

  await check('DSH · automatic history stays stable until confirmed compaction, with recent evidence available on demand', async () => {
    const root = at('dsh-snapshots')
    const host = withRoot(root, attachDshGoMock)
    const id = 'book-one'
    const manager = createManager({ root })
    host.setArchive(id, true)
    host.event(id, user('长篇小说设定：开篇写回到松林，稳定保留人物和故事地点。'))
    host.event(id, assistant('长篇小说里，松林门口有一盏银灯 CEDAR-4139。'))
    assert.equal(host.digest(id), '')
    host.event(id, completion('novel-1'))
    const firstSnapshot = host.digest(id)
    assert.match(firstSnapshot, /CEDAR-4139/)

    const recent = '长篇小说松林剧情补充：门口的银灯里藏着线索 NOVEL-7462。'
    host.event(id, user(recent))
    assert.equal(host.digest(id), firstSnapshot)
    assert.match(digest(manager, id), /NOVEL-7462/)
    host.event(id, completion('novel-2'))
    assert.match(host.digest(id), /NOVEL-7462/)
    for (let i = 3; i <= 5; i++) host.event(id, completion('novel-' + i))

    const afterProfile = host.digest(id)
    assert.ok(manager.stateById(id).profileReady)
    assert.match(afterProfile, /长篇小说松林剧情补充/)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(host.digest(id), afterProfile)
    const restarted = withRoot(root, attachDshMock)
    assert.equal(restarted.digest(id), afterProfile)
    manager.setRuleById(id, 'novel-length', '每轮续写约八百字，沿用既定人物设定。')
    assert.ok(host.digest(id).startsWith(manager.ruleContextFor(id)))
    host.setArchive(id, false)
    assert.equal(host.digest(id), '')
  })


  await check('CLI and MCP · count actual novel prose using a confirmed per-session rule without saving drafts', async () => {
    const root = at('novel-proof')
    const id = 'novel-with-count'
    const other = 'other-novel'
    const m = createManager({ root })
    m.setEnabled(id, true)
    m.setEnabled(other, true)
    const rule = '从上一幕接着写，每轮最终发给用户的小说正文写 300–400 个中文汉字，目标约 350 字。思考、草稿和标点不算。正文不足 300 字就先补够再发送。'
    const args = ['rule-set', '--session', id, '--id', 'novel-word-count', '--text', rule]
    const preview = JSON.parse(ca(root, ...args))
    const control = startMcp(root)
    try {
      await control.initialize()
      const short = '松'.repeat(188) + '。'
      const unconfirmed = await control.tool('check_prose', { session: id, text: short })
      assert.equal(unconfirmed.isError, true)
      const saved = JSON.parse(ca(root, ...args, '--confirm', preview.confirmation))
      assert.equal(saved.applied, true)
      const before = m.stateById(id)
      const fail = await control.tool('check_prose', { session: id, text: short })
      assert.equal(fail.isError, false)
      assert.deepEqual(fail.data, { session: id, hanCount: 188, min: 300, max: 400, pass: false })
      const exact = '云'.repeat(299) + '𠮷，!12 OK'
      const repaired = JSON.parse(run(root, [cli, 'prose-check', '--session', id, '--stdin'], exact))
      assert.deepEqual(repaired, { session: id, hanCount: 300, min: 300, max: 400, pass: true })
      assert.equal((await control.tool('check_prose', { session: id, text: '云'.repeat(401) })).data.pass, false)
      assert.equal((await control.tool('check_prose', { session: other, text: exact })).isError, true)
      assert.deepEqual(m.stateById(id), before)
      assert.equal(existsSync(join(m.directory(id), 'records.jsonl')), false)
      m.setEnabled(id, false)
      assert.equal((await control.tool('check_prose', { session: id, text: exact })).isError, true)
    } finally { await control.close() }
  })


  await check('DSH · verify fiction per session, hide short drafts, and leave unrelated turns unchanged', async () => {
    const root = at('guarded-fiction')
    const host = withRoot(root, attachDshGoMock)
    const m = createManager({ root })
    const id = 'fiction-guard'
    const compactStory = 'short-fiction-guard'
    const other = 'fiction-without-length-rule'
    for (const sessionId of [id, compactStory, other]) m.setEnabled(sessionId, true)
    m.setRuleById(id, 'novel-word-count', '本会话每轮续写的小说正文写 300–500 个中文汉字。')
    m.setRuleById(compactStory, 'novel-word-count', '本会话每轮续写的小说正文写 80–120 个中文汉字。', undefined, true)
    const scopedLlm = { stream: () => assert.fail('Repairs should use the stream mock') }
    host.ctx.get = (key) => key === 'llm' ? scopedLlm : host.ctx[key]
    Object.defineProperty(host.ctx, 'llm', {
      get() { throw new Error('Cordis service is available through get() in this scope') },
    })
    const nativeHint = host.digest(id)
    assert.match(nativeHint, /【DSH 正文验字已开启】.*直接给出300–500 个汉字/)
    assert.match(nativeHint, /400/)
    assert.doesNotMatch(nativeHint, /80–120/)
    assert.match(host.digest(compactStory), /【DSH 正文验字已开启】.*直接给出80–120 个汉字/)
    assert.doesNotMatch(host.digest(compactStory), /300–500/)
    assert.doesNotMatch(host.digest(other), /【DSH 正文验字已开启】/)
    const userMessage = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
    const intro = '樵夫走到渡口，回过身来，向众人挥手。'
    const short = intro + '\n\n' + '江'.repeat(188 - (intro.match(/\p{Script=Han}/gu) ?? []).length) + '。'
    const repaired = '云'.repeat(350)
    const originalUsage = { inputTokens: 51_000, outputTokens: 241, cacheReadTokens: 100_000, cacheWriteTokens: 0 }
    const repairUsage = { inputTokens: 401, outputTokens: 504, cacheReadTokens: 0, cacheWriteTokens: 0 }
    const response = (text, usage) => async function* () {
      yield { type: 'block-start', index: 0, blockType: 'reasoning' }
      yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: '先思考，草稿字数不能算。' } }
      yield { type: 'block-start', index: 1, blockType: 'text' }
      yield { type: 'text-delta', index: 1, text }
      yield { type: 'block-end', index: 1, block: { type: 'text', text } }
      if (usage) yield { type: 'usage', usage }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
    const visible = (chunks) => chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
    const request = (text, fields) => ({
      sessionId: id,
      messages: [
        userMessage(text),
        { role: 'user', source: { kind: 'runtime-context-reminder' }, content: [{ type: 'text', text: '存档参考' }] },
      ],
      ...fields,
    })
    async function collect(stream) {
      const output = []
      for await (const chunk of stream) output.push(chunk)
      return output
    }
    const prompt = '拜拜 我们还会再见的'
    const oldUser = userMessage('OLD_HISTORY_DO_NOT_SEND' + '文'.repeat(150_000))
    const longRequest = request(prompt)
    longRequest.messages.unshift(oldUser)
    longRequest.maxTokens = 16_384
    longRequest.system = 'OLD_SYSTEM_DO_NOT_SEND'
    longRequest.tools = [{ name: 'lookup' }]
    longRequest.toolHistory = { lookup: {} }
    longRequest.stop = ['UNRELATED_STOP']
    let repairs = 0
    const repair = (options) => {
      repairs += 1
      assert.equal(options.sessionId, id)
      assert.equal(options.purpose, 'context-archive-prose-repair')
      const payload = compactRepairPayload(options)
      assert.equal(payload.request, prompt)
      assert.equal(payload.candidate, short)
      assert.deepEqual(payload.rules, [])
      const { hanCount, min, max, target } = payload.prose
      assert.deepEqual({ hanCount, min, max, target }, { hanCount: 188, min: 300, max: 500, target: 400 })
      return response(repaired, repairUsage)()
    }
    const output = await collect(host.stream(longRequest, response(short, originalUsage), repair))
    assert.equal(visible(output), repaired)
    assert.deepEqual(output.filter((chunk) => chunk.type === 'usage'), [{ type: 'usage', usage: originalUsage }])
    assert.equal(repairs, 1)
    assert.equal(output.at(-1).reason.kind, 'stop')

    const alreadyEnough = await collect(host.stream(request('继续写下一段'), response(repaired),
      () => assert.fail('A passing first draft must not make a second model request')))
    assert.equal(visible(alreadyEnough), repaired)
    assert.equal(repairs, 1)
    const failed = await collect(host.stream(request('继续写下一段'), response(short), () => response(short)()))
    assert.equal(visible(failed), '')
    assert.equal(failed.at(-1).reason.kind, 'error')
    assert.equal(failed.at(-1).reason.failure.code, 'CONTEXT_ARCHIVE_PROSE_LENGTH')

    let oversizedRepairs = 0
    const oversized = '云'.repeat(4_200)
    const overBudget = await collect(host.stream(request('继续写下一段'), response(oversized), () => {
      oversizedRepairs += 1
      return response(repaired)()
    }))
    assert.equal(oversizedRepairs, 0)
    assert.equal(visible(overBudget), '')
    assert.match(overBudget.at(-1).reason.failure.message, /输入预算/)

    const atUpperBound = '云'.repeat(500)
    const upperBoundOutput = await collect(host.stream(request('继续写下一段'), response(atUpperBound), repair))
    assert.equal(visible(upperBoundOutput), atUpperBound)
    assert.equal(repairs, 1)

    const compactRequest = request('继续写下一段', { sessionId: compactStory })
    const compactProse = '舟'.repeat(100)
    let compactRepairs = 0
    const compactRepair = (options) => {
      compactRepairs += 1
      assert.equal(options.sessionId, compactStory)
      assert.equal(options.purpose, 'context-archive-prose-repair')
      const payload = compactRepairPayload(options)
      assert.equal(payload.request, '继续写下一段')
      assert.equal(payload.candidate, short)
      assert.deepEqual(payload.rules, [])
      const { hanCount, min, max, target } = payload.prose
      assert.deepEqual({ hanCount, min, max, target }, { hanCount: 188, min: 80, max: 120, target: 100 })
      return response(compactProse)()
    }
    const compactOutput = await collect(host.stream(compactRequest, response(short), compactRepair))
    assert.equal(visible(compactOutput), compactProse)
    assert.equal(compactOutput.at(-1).reason.kind, 'stop')
    const compactAlreadyEnough = await collect(host.stream(compactRequest, response(compactProse), compactRepair))
    assert.equal(visible(compactAlreadyEnough), compactProse)
    assert.equal(compactRepairs, 1)

    const appendStory = 'append-only-fiction'
    m.setEnabled(appendStory, true)
    m.setRuleById(appendStory, 'novel-word-count', '本会话每轮续写的小说正文写 300–400 个中文汉字。')
    const plainResponse = (text, usage) => async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      if (usage) yield { type: 'usage', usage }
      yield { type: 'finish', reason: { kind: 'stop' }, replayState: { response: 'old provider frame' } }
    }
    const continuation = '继续'
    const appendRequest = request(continuation, { sessionId: appendStory })
    const suffix = '风'.repeat(162) + '。'
    const combined = short + '\n\n' + suffix
    let appends = 0
    const appendWith = (text) => (options) => {
      appends += 1
      assert.equal(options.sessionId, appendStory)
      assert.equal(options.purpose, 'context-archive-prose-repair')
      assert.equal(options.maxTokens, 452)
      const payload = compactRepairPayload(options, true)
      assert.equal(payload.request, continuation)
      assert.equal(payload.candidate, short)
      assert.deepEqual(payload.rules, [])
      assert.deepEqual(payload.prose, { hanCount: 188, min: 300, max: 400, target: 350 })
      assert.deepEqual(payload.addition, { min: 112, max: 212, target: 162 })
      return plainResponse(text, repairUsage)()
    }
    const appendedOutput = await collect(host.stream(appendRequest, plainResponse(short, originalUsage), appendWith(suffix)))
    assert.equal(appends, 1)
    assert.equal(visible(appendedOutput), combined)
    assert.equal(appendedOutput.filter(({ type }) => type === 'block-start').length, 1)
    assert.deepEqual(appendedOutput.filter(({ type }) => type === 'block-end').map(({ block }) => block),
      [{ type: 'text', text: combined }])
    assert.deepEqual(appendedOutput.filter(({ type }) => type === 'usage'), [{ type: 'usage', usage: originalUsage }])
    assert.deepEqual(appendedOutput.filter(({ type }) => type === 'finish'), [{ type: 'finish', reason: { kind: 'stop' } }])

    const repeated = await collect(host.stream(appendRequest, plainResponse(short, originalUsage), appendWith(short)))
    assert.equal(appends, 2)
    assert.equal(visible(repeated), '')
    assert.equal(repeated.at(-1).reason.failure.code, 'CONTEXT_ARCHIVE_PROSE_LENGTH')
    const firstParagraph = '竹'.repeat(130) + '。'
    const twoParagraphs = firstParagraph + '\n\n' + '桥'.repeat(58) + '。'
    const earlierParagraphRepeated = await collect(host.stream(appendRequest, plainResponse(twoParagraphs), (options) => {
      assert.equal(compactRepairPayload(options, true).candidate, twoParagraphs)
      return plainResponse(firstParagraph)()
    }))
    assert.equal(visible(earlierParagraphRepeated), '')
    assert.equal(earlierParagraphRepeated.at(-1).reason.failure.code, 'CONTEXT_ARCHIVE_PROSE_LENGTH')
    const unfinished = short.slice(0, -1)
    let fullRewrites = 0
    const completed = await collect(host.stream(appendRequest, plainResponse(unfinished), (options) => {
      fullRewrites += 1
      assert.equal(compactRepairPayload(options).candidate, unfinished)
      return plainResponse(repaired)()
    }))
    assert.equal(fullRewrites, 1)
    assert.equal(visible(completed), repaired)

    for (const options of [
      request('确认'),
      request('今天几号？'),
      request('这轮只写100字'),
      request('继续写下一段', { sessionId: other }),
      request('继续写下一段', { purpose: 'compaction' }),
    ]) {
      const passThrough = await collect(host.stream(options, response(short), repair))
      assert.equal(visible(passThrough), short)
    }
    const known = '目标：机械臂数据归档，保留录屏、轨迹、标注样本和验收。'
    for (let i = 0; i < 5; i++) {
      m.ingest(id, user(known + '归档验收记录编号 ' + i + '。'))
      m.ingest(id, completion('legacy-fiction-compaction-' + i))
    }
    m.ingest(id, user('计划去冰岛旅行，了解火山观景、雷克雅未克酒店、盐水蓝湖和渡轮。'))
    const pending = m.topicWritePendingFor(id)
    assert.ok(pending?.id)
    assert.match(host.digest(id), /新话题写入待确认/)
    assert.match(host.digest(id), /【DSH 正文验字已开启】.*直接给出300–500 个汉字/)
    const pendingOutput = await collect(host.stream(longRequest, response(short), repair))
    assert.equal(visible(pendingOutput), repaired)
    assert.deepEqual(m.topicWritePendingFor(id), pending)
    assert.equal(repairs, 2)
    m.setEnabled(id, false)
    assert.equal(visible(await collect(host.stream(request('继续写下一段'), response(short), repair))), short)
    assert.equal(repairs, 2)
  })


  await check('DSH · skip tools only on scoped plain fiction continuations', () => {
    for (const [name, attachHost] of [['go', attachDshGoMock], ['headless', attachDshMock]]) {
      const root = at('continuation-tools-' + name)
      testDshContinuationTools(withRoot(root, attachHost), root)
    }
  })


  await check('DSH · hide unchecked fiction through tool steps and preserve unrestricted streaming', async () => {
    for (const [name, attachHost] of [['go', attachDshGoMock], ['headless', attachDshMock]]) {
      const root = at('continuation-stream-' + name)
      await testDshStrictStreaming(withRoot(root, attachHost), root)
    }
  })


  await check('DSH · enforce saved format and free-form rules before releasing replies', async () => {
    const root = at('guarded-replies')
    const host = withRoot(root, attachDshGoMock)
    const archive = createManager({ root })
    const jsonChat = 'json-replies'
    const semanticChat = 'classified-evidence'
    const normalChat = 'no-hard-rules'
    for (const id of [jsonChat, semanticChat, normalChat]) archive.setEnabled(id, true)
    archive.setRuleById(jsonChat, 'output-json', '每次回复只输出合法 JSON。', undefined, true)
    const evidenceRule = '给出验收结论时，必须分别说明用户确认的信息和未查证的信息。'
    archive.setRuleById(semanticChat, 'evidence-status', evidenceRule, undefined, true)
    host.ctx.llm = { stream: () => assert.fail('Use the response stream mock') }
    assert.match(host.digest(jsonChat), /【DSH 硬性规则复核已开启】/)
    assert.doesNotMatch(host.digest(normalChat), /【DSH 硬性规则复核已开启】/)

    const chunksFor = (text) => [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text },
      { type: 'block-end', index: 0, block: { type: 'text', text } },
    ]
    const stop = { type: 'finish', reason: { kind: 'stop' } }
    const streamOf = (chunks) => async function* () { yield* chunks }
    const answer = (text) => streamOf([...chunksFor(text), stop])
    const visible = (chunks) => chunks.filter(({ type }) => type === 'text-delta').map(({ text }) => text).join('')
    const signal = new AbortController().signal
    const request = (sessionId, text = '告诉我验收结论。') => ({
      sessionId, model: 'demo', provider: 'test', signal, system: 'Original setup',
      tools: [{ name: 'lookup' }], toolHistory: { lookup: {} }, stop: ['UNRELATED_STOP'],
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '工具启动已由我确认。' }] },
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
        { role: 'user', source: { kind: 'runtime-context-reminder' }, content: [{ type: 'text', text: '旧存档摘要' }] },
      ],
    })
    async function collect(stream) {
      const result = []
      for await (const chunk of stream) result.push(chunk)
      return result
    }
    const noAuxiliary = () => assert.fail('This reply should need no model review or repair')
    const raw = '只是还没验收。'
    const validJson = '{"status":"pending"}'
    let deterministicRepairs = 0
    const repairedJson = await collect(host.stream(request(jsonChat), answer(raw), (options) => {
      deterministicRepairs += 1
      assert.equal(options.purpose, 'context-archive-rule-repair')
      const payload = compactRepairPayload(options)
      assert.equal(payload.request, '告诉我验收结论。')
      assert.equal(payload.candidate, raw)
      assert.equal(payload.prose, null)
      assert.deepEqual(payload.rules, [{ id: 'output-json', text: '每次回复只输出合法 JSON。', hard: true }])
      return answer(validJson)()
    }))
    assert.equal(visible(repairedJson), validJson)
    assert.equal(deterministicRepairs, 1)
    assert.equal(visible(await collect(host.stream(request(jsonChat), answer(validJson), noAuxiliary))), validJson)

    for (const options of [
      request(normalChat),
      request(jsonChat, '确认'),
      request(jsonChat, '给这个会话加一条硬性规则：不要使用某个词。'),
      request(jsonChat, '这轮先不按硬性规则。'),
      { ...request(jsonChat), purpose: 'session-title' },
    ]) {
      assert.equal(visible(await collect(host.stream(options, answer(raw), noAuxiliary))), raw)
    }
    const failedJson = await collect(host.stream(request(jsonChat), answer(raw), () => answer(raw)()))
    assert.equal(visible(failedJson), '')
    assert.equal(failedJson.at(-1).reason.failure.code, 'CONTEXT_ARCHIVE_HARD_RULES')
    const divergent = streamOf([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: raw },
      { type: 'block-end', index: 0, block: { type: 'text', text: validJson } },
      stop,
    ])
    const mismatched = await collect(host.stream(request(jsonChat), divergent, () => divergent()))
    assert.equal(visible(mismatched), '')
    assert.equal(mismatched.at(-1).reason.kind, 'error')
    const failingRepair = await collect(host.stream(request(jsonChat), answer(raw), () => {
      throw new Error('Simulated provider failure')
    }))
    assert.equal(visible(failingRepair), '')
    assert.equal(failingRepair.at(-1).reason.failure.code, 'CONTEXT_ARCHIVE_HARD_RULES')
    const rateLimited = { type: 'finish', reason: { kind: 'error', failure: {
      code: 'RATE_LIMIT', message: 'Retryable provider limit', status: 429, providerRetryAfterMs: 500,
    } } }
    let rateLimitedRepairs = 0
    const rateLimitedRepair = await collect(host.stream(request(jsonChat), answer(raw), () => {
      rateLimitedRepairs += 1
      return streamOf([rateLimited])()
    }))
    assert.equal(rateLimitedRepairs, 1)
    assert.equal(visible(rateLimitedRepair), '')
    assert.equal(rateLimitedRepair.at(-1).reason.failure.code, 'CONTEXT_ARCHIVE_HARD_RULES')
    assert.equal(rateLimitedRepair.at(-1).reason.failure.providerRetryAfterMs, undefined)
    assert.deepEqual(await collect(host.stream(request(jsonChat), streamOf([rateLimited]), noAuxiliary)), [rateLimited])
    for (const options of [
      request(jsonChat, '列出三种角色认为存在硬性规则的场景，直接接着写剧情。'),
      { ...request(jsonChat), messages: [] },
    ]) {
      const constrained = await collect(host.stream(options, answer(raw), () => answer(validJson)()))
      assert.equal(visible(constrained), validJson)
    }

    const corrected = '用户已确认：工具启动成功。未查证：手机实机输出。'
    const auxiliary = []
    const output = await collect(host.stream(request(semanticChat), answer(raw), (options) => {
      auxiliary.push(options.purpose)
      assert.equal(options.tools, undefined)
      assert.equal(options.toolHistory, undefined)
      assert.equal(options.signal, signal)
      if (options.purpose === 'context-archive-rule-repair') {
        const payload = compactRepairPayload(options)
        assert.equal(payload.request, '告诉我验收结论。')
        assert.equal(payload.candidate, raw)
        assert.equal(payload.prose, null)
        assert.deepEqual(payload.rules, [{ id: 'evidence-status', text: evidenceRule, hard: true }])
        return answer(corrected)()
      }
      assert.equal(options.purpose, 'context-archive-rule-review')
      assert.equal(options.sessionId, semanticChat)
      assert.equal(options.provider, 'test')
      assert.equal(options.model, 'demo')
      assert.equal(options.messages.length, 1)
      assert.match(options.system, /你是回复规则核对器/)
      assert.equal(options.stop, undefined)
      const review = JSON.parse(options.messages[0].content[0].text)
      assert.equal(review.request, '告诉我验收结论。')
      assert.deepEqual(review.history, [{ role: 'user', text: '工具启动已由我确认。' }])
      assert.deepEqual(review.rules, [{ id: 'evidence-status', text: evidenceRule, hard: true }])
      return answer(review.candidate === corrected ? '["pass"]' : '["fail"]')()
    }))
    assert.equal(visible(output), corrected)
    assert.deepEqual(auxiliary, [
      'context-archive-rule-review', 'context-archive-rule-repair', 'context-archive-rule-review',
    ])

    const duplicateCandidateCalls = []
    const unchanged = await collect(host.stream(request(semanticChat), answer(raw), (options) => {
      duplicateCandidateCalls.push(options.purpose)
      if (options.purpose === 'context-archive-rule-review') return answer('["fail"]')()
      assert.equal(options.purpose, 'context-archive-rule-repair')
      assert.equal(compactRepairPayload(options).candidate, raw)
      return answer(raw)()
    }))
    assert.equal(visible(unchanged), '')
    assert.equal(unchanged.at(-1).reason.failure.code, 'CONTEXT_ARCHIVE_HARD_RULES')
    assert.deepEqual(duplicateCandidateCalls, ['context-archive-rule-review', 'context-archive-rule-repair'])

    const unverified = await collect(host.stream(request(semanticChat), answer(raw), () => answer('["pass","pass"]')()))
    assert.equal(visible(unverified), '')
    assert.equal(unverified.at(-1).reason.kind, 'error')
    const conditional = await collect(host.stream(request(semanticChat, '下午好'), answer(raw), () => answer('["skip"]')()))
    assert.equal(visible(conditional), raw)
    const changed = await collect(host.stream(request(semanticChat), answer(raw), () => {
      archive.setRuleById(semanticChat, 'evidence-status', '按来源列出验收信息。')
      return answer('["pass"]')()
    }))
    assert.equal(visible(changed), '')
    assert.match(changed.at(-1).reason.failure.message, /状态已变化/)

    const toolBlock = { type: 'block-end', index: 2, block: { type: 'tool-call', name: 'lookup' } }
    const toolFinish = { type: 'finish', reason: { kind: 'tool-calls' }, replayState: { opaque: 'withheld' } }
    const toolReply = await collect(host.stream(request(jsonChat), streamOf([
      ...chunksFor(raw), { type: 'block-start', index: 2, blockType: 'tool-call' }, toolBlock,
      ...chunksFor('工具步骤的中间文字'), toolFinish,
    ]), noAuxiliary))
    assert.equal(visible(toolReply), '')
    assert.ok(toolReply.includes(toolBlock))
    assert.deepEqual(toolReply.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })

    const known = '目标：机械臂数据归档，保留录屏、轨迹、标注样本和验收。'
    for (let i = 0; i < 5; i++) {
      archive.ingest(jsonChat, user(known + '归档验收记录编号 ' + i + '。'))
      archive.ingest(jsonChat, completion('hard-rule-compaction-' + i))
    }
    const newTopic = '计划去冰岛旅行，了解火山观景、雷克雅未克酒店、盐水蓝湖和渡轮。'
    archive.ingest(jsonChat, user(newTopic))
    assert.ok(archive.topicWritePendingFor(jsonChat)?.id)
    assert.match(host.digest(jsonChat), /【DSH 硬性规则复核已开启】/)
    const whilePending = await collect(host.stream(request(jsonChat, newTopic), answer(raw), () => answer(validJson)()))
    assert.equal(visible(whilePending), validJson)
  })


  await check('Codex · lifecycle hooks, deduplicated completion and re-enable boundary', () => {
    const root = at('codex')
    const id = 'codex-thread'
    const hook = (event, extra = {}) => run(root, [codexHook], JSON.stringify({ session_id: id, hook_event_name: event, ...extra }))
    hook('UserPromptSubmit', { turn_id: 'turn-off', prompt: 'CODEX_DISABLED_BEFORE' })
    assert.equal(status(root, id).enabled, false)
    ca(root, 'on', '--session', id)
    hook('UserPromptSubmit', { turn_id: 'turn-on', prompt: 'CODEX_ACTIVE_PROMPT' })
    hook('Stop', { turn_id: 'turn-on', last_assistant_message: 'CODEX_ACTIVE_ASSISTANT' })
    const compact = { turn_id: 'turn-on', trigger: 'auto' }
    hook('PreCompact', compact)
    assert.equal(status(root, id).compressions, 0)
    hook('PostCompact', compact)
    hook('PostCompact', compact)
    assert.equal(status(root, id).compressions, 1)
    const output = JSON.parse(hook('SessionStart', { source: 'compact' }))
    assert.match(output.hookSpecificOutput.additionalContext, /CODEX_ACTIVE_PROMPT/)
    const interrupted = { turn_id: 'interrupted-turn', trigger: 'manual' }
    hook('PreCompact', interrupted)
    ca(root, 'off', '--session', id)
    ca(root, 'on', '--session', id)
    hook('PostCompact', interrupted)
    assert.equal(status(root, id).compressions, 1)
    run(root, [codexNotify, JSON.stringify({ type: 'agent-turn-complete', 'thread-id': id, 'input-messages': ['LEGACY_UNVERIFIED_NOTIFY_TEXT'] })])
    const journal = read(status(root, id).folder, 'journal.md')
    assert.match(journal, /CODEX_ACTIVE_ASSISTANT/)
    assert.doesNotMatch(journal, /CODEX_DISABLED_BEFORE|LEGACY_UNVERIFIED_NOTIFY_TEXT/)
  })

  await check('Claude Code · simulated hooks honor consent and confirmed completion', () => {
    const root = at('claude')
    const id = 'claude-hook-session'
    const hook = (event, extra = {}) => run(root, [claude], JSON.stringify({ session_id: id, hook_event_name: event, ...extra }))
    hook('UserPromptSubmit', { prompt: 'CLAUDE_BACKFILL_PRE_OPT_IN' })
    assert.equal(status(root, id).enabled, false)
    ca(root, 'on', '--session', id)
    hook('UserPromptSubmit', { prompt: 'CLAUDE_ACTIVE_MESSAGE' })
    hook('Stop', { last_assistant_message: 'CLAUDE_ACTIVE_ASSISTANT' })
    const transcript = at('claude-synthetic-transcript.jsonl')
    writeFileSync(transcript, JSON.stringify({ type: 'user', message: { role: 'user', content: 'CLAUDE_OFF_TRANSCRIPT_ONLY' } }) + '\n')
    hook('PreCompact', { transcript_path: transcript, trigger: 'auto' })
    assert.equal(status(root, id).compressions, 0)
    hook('PostCompact', { transcript_path: transcript, trigger: 'auto', compact_summary: 'Synthetic compaction finished', turn_id: 'claude-c1' })
    assert.equal(status(root, id).compressions, 1)
    const output = hook('SessionStart', { transcript_path: transcript, source: 'compact' })
    assert.match(JSON.parse(output).hookSpecificOutput.additionalContext, /CLAUDE_ACTIVE_MESSAGE/)
    const folder = status(root, id).folder
    assert.match(read(folder, 'journal.md'), /CLAUDE_ACTIVE_ASSISTANT/)
    assert.doesNotMatch(read(folder, 'journal.md'), /CLAUDE_OFF_TRANSCRIPT_ONLY|CLAUDE_BACKFILL_PRE_OPT_IN/)
  })

  await check('Codex and Claude Code · compaction before the first archived message', () => {
    for (const [name, adapter] of [['codex', codexHook], ['claude', claude]]) {
      const root = at(name + '-empty-compaction')
      const id = 'newly-enabled'
      ca(root, 'on', '--session', id)
      const hooks = (event) => run(root, [adapter], JSON.stringify({
        session_id: id, hook_event_name: event, trigger: 'manual', turn_id: 'T1',
      }))
      hooks('PreCompact')
      assert.equal(status(root, id).compressions, 0)
      hooks('PostCompact')
      assert.equal(status(root, id).compressions, 1)
    }
  })

  await check('CLI and MCP · update a standing rule and locate exact evidence by session', async () => {
    const root = at('rules-lifecycle')
    const id = 'explicit-rules'
    const userRule = '长期规则：正式答复至少 300 字。'
    ca(root, 'on', '--session', id)
    confirmCliEdit(root, ['rule-set', '--session', id, '--id', 'min-response', '--text', userRule])
    const server = startMcp(root)
    try {
      await server.initialize()
      const pre = await server.tool('rules', { session: id })
      assert.deepEqual(pre.data, [{ id: 'min-response', text: userRule }])
      assert.equal((await server.tool('rule_set', { id: 'min-response', text: 'Missing exact session' })).isError, true)
      assert.equal((await server.tool('search', { query: 'Missing exact session' })).isError, true)
      const newRule = { session: id, id: 'min-response', text: '以后正式答复至少 250 字。' }
      const proposed = await server.tool('rule_set', newRule)
      assert.equal(proposed.data.pendingConfirmation, true)
      assert.deepEqual((await server.tool('rules', { session: id })).data, [{ id: 'min-response', text: userRule }])
      const changed = await server.tool('rule_set', { ...newRule, confirmation: proposed.data.confirmation })
      assert.equal(changed.data.applied, true)
      assert.match(ca(root, 'digest', '--session', id).split('\\n').slice(0, 4).join(' '), /250/)
      ca(root, 'ingest', '--session', id, '--text', 'VERIFIED_EVIDENCE_FOR_MCP')
      const found = await server.tool('search', { session: id, query: 'VERIFIED_EVIDENCE_FOR_MCP', mode: 'exact' })
      assert.equal(found.data.hits.length, 1)
      const record = await server.tool('read', { session: id, seq: found.data.hits[0].seq })
      assert.equal(record.data.record.text, 'VERIFIED_EVIDENCE_FOR_MCP')
      assert.equal(record.data.record.evidence, 'original')
      const earliest = await server.tool('search', { session: id, role: 'user', order: 'earliest', limit: 1 })
      assert.equal(earliest.data.hits[0].seq, found.data.hits[0].seq)
      assert.equal((await server.tool('search', { session: id, query: '  ' })).isError, true)
      const firstFromCli = JSON.parse(ca(root, 'search', '--session', id, '--role', 'user', '--order', 'earliest', '--limit', '1'))
      assert.equal(firstFromCli.hits[0].seq, found.data.hits[0].seq)
      const viaCli = JSON.parse(ca(root, 'search', '--session', id, '--query', 'VERIFIED_EVIDENCE_FOR_MCP', '--mode', 'exact'))
      assert.equal(viaCli.hits[0].seq, found.data.hits[0].seq)
      assert.equal(JSON.parse(ca(root, 'read', '--session', id, '--seq', String(viaCli.hits[0].seq))).record.text, 'VERIFIED_EVIDENCE_FOR_MCP')
      const drop = { session: id, id: 'min-response' }
      const removal = await server.tool('rule_remove', drop)
      assert.equal(removal.data.pendingConfirmation, true)
      assert.equal((await server.tool('rules', { session: id })).data.length, 1)
      const deleted = await server.tool('rule_remove', { ...drop, confirmation: removal.data.confirmation })
      assert.equal(deleted.data.applied, true)
      assert.deepEqual((await server.tool('rules', { session: id })).data, [])
    } finally { await server.close() }
  })

  await check('CLI and MCP · confirm, verify and restore hard rules by session', async () => {
    const root = at('hard-rules')
    const id = 'hard-rule-session'
    const other = 'other-hard-rule-session'
    const manager = createManager({ root })
    ca(root, 'on', '--session', id)
    ca(root, 'on', '--session', other)
    const rpc = startMcp(root)
    const format = { session: id, id: 'output-format', text: '每次回复只输出合法 JSON。' }
    const formatArgs = ['rule-set', '--session', id, '--id', format.id, '--text', format.text, '--hard']
    const outcome = (report) => Object.fromEntries(report.results.map(({ id: ruleId, result }) => [ruleId, result]))
    try {
      await rpc.initialize()
      const preview = JSON.parse(ca(root, ...formatArgs))
      assert.equal(preview.pendingConfirmation, true)
      assert.equal(preview.beforeHard, false)
      assert.equal(preview.afterHard, true)
      assert.deepEqual((await rpc.tool('rules', { session: id })).data, [])
      assert.equal(existsSync(manager.directory(id)), false)
      const wrongType = await rpc.tool('rule_set', { ...format, hard: false, confirmation: preview.confirmation })
      assert.equal(wrongType.isError, true)
      assert.equal(existsSync(manager.directory(id)), false)
      const saved = await rpc.tool('rule_set', { ...format, hard: true, confirmation: preview.confirmation })
      assert.equal(saved.data.applied, true)
      assert.deepEqual(saved.data.items, [{ id: format.id, text: format.text, hard: true }])

      const forbidden = '每次回复不得包含「保密」。'
      confirmCliEdit(root, ['rule-set', '--session', id, '--id', 'forbidden-term', '--text', forbidden, '--hard'])
      const style = { session: id, id: 'style', text: '用细腻克制的文风，人物塑造要有层次。', hard: true }
      const stylePreview = await rpc.tool('rule_set', style)
      assert.equal(stylePreview.data.pendingConfirmation, true)
      const styleSave = await rpc.tool('rule_set', { ...style, confirmation: stylePreview.data.confirmation })
      assert.equal(styleSave.data.applied, true)
      confirmCliEdit(root, ['rule-set', '--session', other, '--id', format.id, '--text', format.text])

      const folder = manager.directory(id)
      const metaBefore = read(folder, 'meta.json')
      const hiddenDraft = '不合格式的草稿'
      const inspected = await rpc.tool('check_reply', { session: id, text: hiddenDraft })
      assert.equal(inspected.isError, false)
      assert.equal(inspected.data.session, id)
      assert.deepEqual(outcome(inspected.data), { 'output-format': 'fail', 'forbidden-term': 'pass', style: 'review' })
      const cliReport = JSON.parse(run(root, [cli, 'reply-check', '--session', id, '--stdin'], '{"状态":"保密"}'))
      assert.equal(cliReport.session, id)
      assert.deepEqual(outcome(cliReport), { 'output-format': 'pass', 'forbidden-term': 'fail', style: 'review' })
      const safe = await rpc.tool('check_reply', { session: id, text: '{"状态":"完成"}' })
      assert.deepEqual(outcome(safe.data), { 'output-format': 'pass', 'forbidden-term': 'pass', style: 'review' })
      assert.deepEqual((await rpc.tool('check_reply', { session: other, text: hiddenDraft })).data, { session: other, results: [] })
      assert.equal(read(folder, 'meta.json'), metaBefore)
      assert.equal(existsSync(join(folder, 'records.jsonl')), false)

      const host = withRoot(root, attachDshGoMock)
      const remembered = '核心约束验收标记 HARD_RULE_COMPACTION_TEST'
      host.event(id, { ...user(remembered), seq: 1 })
      host.event(id, { ...completion('hard-rule-compaction'), seq: 2 })
      const restarted = createManager({ root })
      assert.equal(restarted.stateById(id).compressions, 1)
      assert.ok(host.digest(id).startsWith(restarted.ruleContextFor(id)))
      assert.match(host.digest(id), /\[output-format\]【硬性】/)
      assert.match(host.digest(id), /HARD_RULE_COMPACTION_TEST/)
      assert.equal(restarted.rulesById(id).every((rule) => rule.hard === true), true)
      assert.doesNotMatch(restarted.ruleContextFor(other), /【硬性】/)

      const edited = { ...format, text: format.text + '\n此要求适用于当前会话。' }
      const editPreview = await rpc.tool('rule_set', edited)
      assert.equal(editPreview.data.beforeHard, true)
      assert.equal(editPreview.data.afterHard, true)
      const editedRule = await rpc.tool('rule_set', { ...edited, confirmation: editPreview.data.confirmation })
      assert.deepEqual(editedRule.data.items[0], { id: format.id, text: edited.text, hard: true })
      const deleteArgs = { session: id, id: format.id }
      const oldRemoval = await rpc.tool('rule_remove', deleteArgs)
      assert.equal(oldRemoval.data.beforeHard, true)
      const soften = { ...edited, hard: false }
      const softenPreview = await rpc.tool('rule_set', soften)
      assert.equal(softenPreview.data.beforeHard, true)
      assert.equal(softenPreview.data.afterHard, false)
      const softened = await rpc.tool('rule_set', { ...soften, confirmation: softenPreview.data.confirmation })
      assert.deepEqual(softened.data.items[0], { id: format.id, text: edited.text })
      assert.equal((await rpc.tool('rule_remove', { ...deleteArgs, confirmation: oldRemoval.data.confirmation })).isError, true)
      assert.deepEqual(
        outcome((await rpc.tool('check_reply', { session: id, text: hiddenDraft })).data),
        { 'forbidden-term': 'pass', style: 'review' },
      )
      const removal = await rpc.tool('rule_remove', deleteArgs)
      assert.equal((await rpc.tool('rule_remove', { ...deleteArgs, confirmation: removal.data.confirmation })).data.applied, true)
      const recreate = { ...format, hard: true }
      assert.equal((await rpc.tool('rule_set', { ...recreate, confirmation: preview.confirmation })).isError, true)
      const freshPreview = await rpc.tool('rule_set', recreate)
      host.event(id, { ...user('确认保存这条硬性规则。'), seq: 3 })
      assert.equal((await rpc.tool('rule_set', { ...recreate, confirmation: freshPreview.data.confirmation })).data.applied, true)
      const freshRemoval = await rpc.tool('rule_remove', deleteArgs)
      assert.equal((await rpc.tool('rule_remove', { ...deleteArgs, confirmation: freshRemoval.data.confirmation })).data.applied, true)
      const recreateAgain = await rpc.tool('rule_set', recreate)
      assert.equal((await rpc.tool('rule_set', { ...recreate, confirmation: recreateAgain.data.confirmation })).data.applied, true)
      assert.equal((await rpc.tool('rule_remove', { ...deleteArgs, confirmation: freshRemoval.data.confirmation })).isError, true)
      ca(root, 'off', '--session', id)
      assert.equal((await rpc.tool('check_reply', { session: id, text: hiddenDraft })).isError, true)
      await assert.rejects(execute(node, [cli, 'reply-check', '--session', id, '--text', hiddenDraft], { env: envFor(root) }), /已关闭/)
    } finally { await rpc.close() }
  })

  await check('Codex and Claude Code · current rules injected on prompt, precede compacted history', () => {
    for (const [name, adapter] of [['codex', codexHook], ['claude', claude]]) {
      const root = at(name + '-rules')
      const id = 'host-rules-enabled'
      ca(root, 'on', '--session', id)
      ca(root, 'ingest', '--session', id, '--text', 'OLD_CHAT_HISTORY_FOR_SUMMARY')
      confirmCliEdit(root, ['rule-set', '--session', id, '--id', 'min-length', '--text', '今后正式答复至少 300 字。'])
      const hook = (event, extra = {}) => run(root, [adapter], JSON.stringify({ session_id: id, hook_event_name: event, ...extra }))
      const prompt = JSON.parse(hook('UserPromptSubmit', { prompt: '继续当前任务', turn_id: 'T1' })).hookSpecificOutput
      assert.equal(prompt.hookEventName, 'UserPromptSubmit')
      assert.match(prompt.additionalContext, /至少 300 字/)
      assert.doesNotMatch(prompt.additionalContext, /OLD_CHAT_HISTORY_FOR_SUMMARY/)
      const resumed = JSON.parse(hook('SessionStart', { source: 'compact' })).hookSpecificOutput
      assert.ok(resumed.additionalContext.startsWith(prompt.additionalContext))
      assert.match(resumed.additionalContext, /OLD_CHAT_HISTORY_FOR_SUMMARY/)
      ca(root, 'off', '--session', id)
      assert.equal(hook('UserPromptSubmit', { prompt: '关闭后的输入不归档', turn_id: 'T2' }), '')
    }
  })

  await check('CLI/MCP manual notes · previews cannot write, replace or delete until matching confirmation', async () => {
    const root = at('manual-notes')
    const id = 'explicit-note-actions'
    ca(root, 'on', '--session', id)
    const planArgs = ['note-set', '--session', id, '--id', 'release-note', '--text', '等负责人确认，保持内部。']
    const plan = JSON.parse(ca(root, ...planArgs))
    assert.equal(plan.pendingConfirmation, true)
    assert.deepEqual(JSON.parse(ca(root, 'notes', '--session', id, '--json')), [])
    const saved = JSON.parse(ca(root, ...planArgs, '--confirm', plan.confirmation))
    assert.equal(saved.applied, true)
    const folder = status(root, id).folder
    assert.match(read(folder, 'notes.json'), /保持内部/)
    const rpc = startMcp(root)
    try {
      await rpc.initialize()
      ca(root, 'on', '--session', 'another-archive')
      const wrongSession = await rpc.tool('note_set', { session: 'another-archive', id: 'release-note', text: '等负责人确认，保持内部。', confirmation: plan.confirmation })
      assert.equal(wrongSession.isError, true)
      assert.deepEqual((await rpc.tool('notes', { session: 'another-archive' })).data, [])
      const drop = { session: id, id: 'release-note' }
      const removal = await rpc.tool('note_remove', drop)
      assert.equal(removal.data.pendingConfirmation, true)
      assert.match(read(folder, 'notes.json'), /保持内部/)
      confirmCliEdit(root, ['note-set', '--session', id, '--id', 'release-note', '--text', '当前等待新的验收凭据。'])
      assert.equal((await rpc.tool('note_remove', { ...drop, confirmation: removal.data.confirmation })).isError, true)
      const current = await rpc.tool('note_remove', drop)
      assert.equal((await rpc.tool('note_remove', { ...drop, confirmation: current.data.confirmation })).data.applied, true)
      assert.deepEqual(JSON.parse(read(folder, 'notes.json')), [])
    } finally { await rpc.close() }
  })

  console.log(JSON.stringify({ ok: results.every((entry) => entry.ok), results }, null, 2))
  if (results.some((entry) => !entry.ok)) process.exitCode = 1
} finally {
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
