#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { runArchiveHook } from '../hook-support.mjs'

runArchiveHook('claude-code', readFileSync(0, 'utf8'))
