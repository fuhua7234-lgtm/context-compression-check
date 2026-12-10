# Codex 适配

适用于支持 `UserPromptSubmit`、`Stop`、`PreCompact`、`PostCompact` 和 `SessionStart` 的 Codex。使用 Node.js 20 或以上。

1. 把 `config.example.toml` 的表合并到 Codex 配置。用本机绝对路径替换 `/absolute/path/portable`，保留路径周围的引号。
2. 用 `node /实际路径/portable/bin/ca.mjs on --session <当前 session_id>` 单独开启需要归档的聊天。也可使用 MCP `context_archive_toggle`，明确传入当前会话 ID 和 `enabled: true`。
3. `UserPromptSubmit` 记下当轮输入，`Stop` 记下对应回复。配对的 `PreCompact` 和 `PostCompact` 记录宿主已完成的压缩，`SessionStart` 的 `compact` 事件按需注入存档摘要。
4. 用同一会话 ID 调用 `status` 或 `digest`，关闭时调用 `off` 或传 `enabled: false`。
5. `UserPromptSubmit` 提供已保存规则，并在检测到偏移的当前一轮带入待确认提醒。助手先确认偏移消息是写入还是跳过，之后按条件另行确认是否切换主主题。操作见 [CLI 和 MCP](../../README.md#主题偏移)。

钩子与 MCP 必须使用同一个归档根。若使用 `CA_HOME`，请在启动 Codex 的环境里统一配置。需要共享 DSH 根目录时也可统一配置 `DSH_HOME`。只在 MCP 配置里设置路径会让两套入口使用不同档案。

原有 `notify` 配置可移除。如果保留，脚本只提示迁移。旧通知只在回合结束时送达，缺少判断回合开始时存档状态所需的数据。

[Codex 生命周期钩子](https://learn.chatgpt.com/docs/hooks)
