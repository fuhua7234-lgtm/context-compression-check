#!/usr/bin/env node
// Older notify payloads arrive after an entire turn and cannot verify the opening archive state.
process.stderr.write('context-archive: legacy notify is disabled. Configure the Codex lifecycle hooks from config.example.toml.\n')
