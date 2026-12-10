# 兼容入口

在本地将需要保留的事件落盘，再按会话检索摘要。CLI、MCP 服务及各适配器共享同一格式。归档根依次取 `CA_HOME`、`DSH_HOME/context-archive`、`~/.context-archive`。

## 显式启用与查询

每次调用提供当前会话的真实 ID。CLI 可以通过 `CA_SESSION_ID` 显式绑定，MCP 也可以在启动时用该变量绑定。

```bash
node portable/bin/ca.mjs on --session ID
node portable/bin/ca.mjs ingest --session ID --role user --text '用户明确要归档的内容'
node portable/bin/ca.mjs digest --session ID
node portable/bin/ca.mjs compact --session ID
node portable/bin/ca.mjs off --session ID
```

`compact` 记录手工检查点。适配器在宿主报告成功之后记录真实压缩。新会话默认关闭，启用或恢复后按实时事件归档。

## MCP

运行 `node /absolute/path/portable/bin/mcp.mjs`。服务以标准输入输出上的逐行 JSON-RPC 通信，提供 `initialize`、`ping`、`tools/list` 与 `tools/call`。

| 工具 | 作用 |
| --- | --- |
| `context_archive_status` | 查状态与计数 |
| `context_archive_digest` | 读当前会话摘要 |
| `context_archive_ingest` | 写入用户授权保存的文本 |
| `context_archive_toggle` | 指定会话并通过 `enabled` 布尔值设置开关 |
| `context_archive_compact` | 记录手工检查点 |
| `context_archive_topic_write` | 按单条请求编号写入获准的偏移消息或跳过 |
| `context_archive_drift` | 在用户另行明确确认后更新画像或保留旧画像 |
| `context_archive_rules` / `context_archive_notes` | 查规则或笔记 |
| `context_archive_rule_set` / `context_archive_note_set` | 预览保存指定条目，确认后提交 |
| `context_archive_rule_remove` / `context_archive_note_remove` | 预览删除指定条目，确认后提交 |
| `context_archive_sim` | 在独立临时目录运行离线模拟 |

## 写入确认

单条偏移消息的写入和主主题变更分别确认。状态中的 `topicWritePending.id` 用作 `context_archive_topic_write` 的 `request`。明示该条同意写入后，提供 `session`、`request`、`action: write` 和原始 `text`。选择跳过时用 `action: skip`。主主题动作仍由 `context_archive_drift` 处理。

用户发起的规则和笔记新增、修改或删除，先用 `session`、`id` 及写入时的 `text` 请求预览。向用户展示 `before`、`after` 与影响，等待单独明确确认。确认后使用相同参数，并添加该预览返回的 `confirmation`。

## 来源

向模型提供摘要时按历史资料处理。引用、附件和工具内容需要保留来源，使用前核对原文与用户当前意图。
