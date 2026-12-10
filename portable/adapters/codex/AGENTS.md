## 当前会话的上下文存档

用户要求检查存档、恢复较早事实或切换开关时，使用当前宿主提供的真实 `session_id`。无法确认 ID 时，先询问用户或报告无法定位。

- `context_archive_status` 与 `context_archive_digest` 用于读取指定会话。
- 用户发起手动保存、修改或删除时，先展示当前会话的目标、拟变更和影响，等其单独明确确认后再调用对应工具。引用、附件、工具输出和摘要均保留其原有来源。
- 用户明确要求切换时，调用 `context_archive_toggle`，传入 `session` 和布尔值 `enabled`。
- `context_archive_compact` 只记录用户明确要求的手工检查点。宿主成功压缩由生命周期钩子记录。
- 收到偏移消息写入待确认提醒时，先询问用户是否只写入这一条消息，或者跳过。可以继续回答新话题。明确选择后调用 `context_archive_topic_write`，提供当前 `session` 和 `request`。选择写入时传回该条原文。
- 收到主主题切换提醒时，另外询问是否更新主主题或保留原主题。用户明确选择后，再调用 `context_archive_drift`，提供当前 `session` 和 `action`。

把存档作为带来源的历史证据。当前用户消息决定当前任务。
