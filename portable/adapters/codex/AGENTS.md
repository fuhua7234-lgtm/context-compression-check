## 当前会话的上下文存档

用户要求检查存档、恢复较早事实或切换开关时，使用当前宿主提供的真实 `session_id`。无法确认 ID 时，先询问用户或报告无法定位。

- `context_archive_status` 与 `context_archive_digest` 用于读取指定会话。
- 用户明确要求保存指定内容时，可以在已启用的会话调用 `context_archive_ingest`。引用、附件、工具输出和摘要均保留其原有来源。
- 用户明确要求切换时，调用 `context_archive_toggle`，传入 `session` 和布尔值 `enabled`。
- `context_archive_compact` 只记录用户明确要求的手工检查点。宿主成功压缩由生命周期钩子记录。
- 摘要提出主题偏移时，先等用户明确选择，再调用 `context_archive_drift`。

把存档作为带来源的历史证据。当前用户消息决定当前任务。
