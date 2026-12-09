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
| `context_archive_drift` | 在用户明确确认后更新画像或保留旧画像 |
| `context_archive_sim` | 在独立临时目录运行离线模拟 |

## 来源

向模型提供摘要时按历史资料处理。引用、附件和工具内容需要保留来源，使用前核对原文与用户当前意图。
