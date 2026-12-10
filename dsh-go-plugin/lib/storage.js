// Local archive persistence. Mutations are serialized across the CLI, hooks and host.
import {
  closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, readSync, renameSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'

const rest = new Int32Array(new SharedArrayBuffer(4))

export function digestId(text) {
  return createHash('sha256').update(text).digest('hex')
}

function info(path) {
  try {
    const st = lstatSync(path)
    if (st.isSymbolicLink()) throw new Error('Archive refuses a symlink: ' + path)
    return st
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
}

export function fileSize(path) {
  const st = info(path)
  if (st && !st.isFile()) throw new Error('Archive expected a file: ' + path)
  return st?.size ?? 0
}

export function readText(path) {
  if (!info(path)) return ''
  try {
    return readFileSync(path, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return ''
    throw err
  }
}

export function readJson(path) {
  const text = readText(path)
  return text ? JSON.parse(text) : null
}

function unlink(path) {
  try { unlinkSync(path) } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }
}

export function atomicWrite(path, text) {
  const tmp = path + '.tmp-' + randomUUID()
  try {
    writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 })
    // Windows security scanners and other readers can briefly block an atomic replace.
    // Retry the rename itself so readers always see the previous or the new complete file.
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, path)
        break
      } catch (error) {
        if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 9) throw error
        Atomics.wait(rest, 0, 0, 10 * (attempt + 1))
      }
    }
  } finally {
    unlink(tmp)
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    if (err.code === 'ESRCH') return false
    if (err.code === 'EPERM') return true
    throw err
  }
}

// Each contender owns a unique file. Dead contenders can be safely removed
// without deleting a replacement lock created by another process.
export function withArchiveLock(root, action) {
  const dir = join(root, '.writers')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!info(dir)?.isDirectory()) throw new Error('Invalid archive lock directory')
  const own = String(process.pid) + '-' + randomUUID()
  const ownPath = join(dir, own)
  const candidates = () => readdirSync(dir).filter((name) => /^\d+-[0-9a-f-]{36}$/i.test(name))
  const active = (name) => {
    const path = join(dir, name)
    if (!alive(Number(name.split('-')[0]))) {
      unlink(path)
      return null
    }
    const text = readText(path)
    return text || (existsSync(path) ? 'choosing' : null)
  }
  writeFileSync(ownPath, 'choosing', { flag: 'wx', mode: 0o600 })
  try {
    let ticket = 1
    for (const name of candidates()) {
      if (name === own) continue
      const value = Number(active(name))
      if (Number.isSafeInteger(value)) ticket = Math.max(ticket, value + 1)
    }
    atomicWrite(ownPath, String(ticket))
    const deadline = Date.now() + 12_000
    for (;;) {
      let waiting = false
      for (const name of candidates()) {
        if (name === own) continue
        const value = active(name)
        if (value === null) continue
        const other = Number(value)
        if (value === 'choosing' || other < ticket || (other === ticket && name < own)) {
          waiting = true
          break
        }
      }
      if (!waiting) return action()
      if (Date.now() >= deadline) throw new Error('Archive is busy. Try the operation again.')
      Atomics.wait(rest, 0, 0, 10)
    }
  } finally {
    unlink(ownPath)
  }
}

export function isArchiveFolder(path) {
  const st = info(path)
  if (st && !st.isDirectory()) throw new Error('Archive expected a directory: ' + path)
  return Boolean(st)
}

function readRange(path, offset, length) {
  if (!length) return Buffer.alloc(0)
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.alloc(length)
    let total = 0
    while (total < length) {
      const count = readSync(fd, buffer, total, length - total, offset + total)
      if (!count) throw new Error('Archive file ended unexpectedly: ' + path)
      total += count
    }
    return buffer
  } finally {
    closeSync(fd)
  }
}

export function readFactTail(path, end, maxBytes) {
  if (!end) return ''
  const offset = Math.max(0, end - maxBytes)
  const text = readRange(path, offset, end - offset).toString('utf8')
  return offset ? text.slice(text.indexOf('\n') + 1) : text
}

export function prepareJournal(dir, text, maxBytes, journalPart) {
  const file = 'journal.md'
  const size = fileSize(join(dir, file))
  if (size > maxBytes) {
    let part = journalPart
    let previous
    do { previous = 'journal.' + ++part + '.md' } while (info(join(dir, previous)))
    return { file, offset: 0, text, previous, previousSize: size, part }
  }
  return { file, offset: size, text, part: journalPart }
}

function appendPrepared(dir, op) {
  if (!['journal.md', 'facts.jsonl', 'records.jsonl'].includes(op.file) ||
      typeof op.text !== 'string' || !Number.isSafeInteger(op.offset) || op.offset < 0) {
    throw new Error('Invalid archive write record')
  }
  const path = join(dir, op.file)
  if (op.previous) {
    if (op.file !== 'journal.md' || !/^journal\.\d+\.md$/.test(op.previous)) throw new Error('Invalid journal segment')
    const previous = join(dir, op.previous)
    if (!info(previous)) {
      if (fileSize(path) !== op.previousSize) throw new Error('Journal changed during rotation')
      // Writers hold the archive lock. A completed rename is observable on
      // restart, so recovery will not overwrite this segment.
      renameSync(path, previous)
    }
    const prev = info(previous)
    if (!prev?.isFile() || prev.size !== op.previousSize) throw new Error('Journal segment changed during rotation')

  }

  const bytes = Buffer.from(op.text)
  const size = fileSize(path)
  const present = size - op.offset
  if (present < 0 || present > bytes.length ||
      (present > 0 && !readRange(path, op.offset, present).equals(bytes.subarray(0, present)))) {
    throw new Error('Archive changed while a write was pending: ' + path)
  }
  if (present === bytes.length) return
  // Never truncate a partially written record. Complete and verify that record
  // at its designated offset before publishing its state.
  const fd = openSync(path, 'a', 0o600)
  try {
    let done = present
    while (done < bytes.length) {
      const count = writeSync(fd, bytes, done, bytes.length - done)
      if (!count) throw new Error('Archive append made no progress: ' + path)
      done += count
    }
  } finally {
    closeSync(fd)
  }
}

function replay(dir, id, tx) {
  const metaPath = join(dir, 'meta.json')
  const meta = readJson(metaPath)
  if (meta && meta.sessionId !== id) throw new Error('Archive metadata belongs to another session')
  if (tx?.meta?.sessionId !== id || !tx.meta.commitId || !Array.isArray(tx.appends)) {
    throw new Error('Invalid pending archive record')
  }
  if (meta?.commitId === tx.meta.commitId) return
  if ((meta?.commitId ?? null) !== tx.baseCommitId) throw new Error('Archive revision changed during recovery')
  apply(dir, tx)
}

function apply(dir, tx) {
  for (const op of tx.appends) appendPrepared(dir, op)
  if (tx.profile) atomicWrite(join(dir, 'profile.json'), JSON.stringify(tx.profile))
  if (tx.writeRules === true) atomicWrite(join(dir, 'rules.json'), JSON.stringify(tx.meta.rules, null, 2) + '\n')
  if (tx.writeNotes === true) atomicWrite(join(dir, 'notes.json'), JSON.stringify(tx.meta.notes, null, 2) + '\n')
  if (typeof tx.memory === 'string') atomicWrite(join(dir, 'memory.md'), tx.memory)
  atomicWrite(join(dir, 'meta.json'), JSON.stringify(tx.meta))
}

export function recover(dir, id) {
  const pending = join(dir, '.pending.json')
  const tx = readJson(pending)
  if (!tx) return
  replay(dir, id, tx)
  unlink(pending)
}

export function commit(dir, id, tx) {
  const pending = join(dir, '.pending.json')
  if (info(pending)) throw new Error('Recover the pending archive write before committing')
  if (tx.meta.sessionId !== id) throw new Error('Archive write belongs to another session')
  atomicWrite(pending, JSON.stringify(tx))
  apply(dir, tx)
  unlink(pending)
}

export function writeConfig(path, config) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  atomicWrite(path, JSON.stringify(config, null, 2))
}
