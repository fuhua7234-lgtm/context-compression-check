# Codex 适配

自动归档适用于支持 `UserPromptSubmit`、`Stop`、`PreCompact`、`PostCompact` 和 `SessionStart` 的本地 Codex，需要 Node.js 20 或以上。只使用 Skill 时，按 [安装说明](../../../README.md#只使用-skill-检查对话) 放入完整的 Skill 目录即可。

1. 从 [`config.example.toml`](config.example.toml) 合并对应配置到 `~/.codex/config.toml`，或使用可信项目的 `.codex/config.toml`。如果设置了 `CODEX_HOME`，用户级配置在该目录。用安装目录中 `portable` 的绝对路径替换示例路径，保留路径周围的引号。保留已有配置，每个钩子只注册一次。
2. 重新打开 Codex，检查并信任新增的钩子。CLI 使用 `/hooks`。桌面版可用输入框的「Review hooks」或「Settings → Hooks」。Codex 会跳过尚未信任的钩子。配置了示例里的 MCP 时，可在客户端查看 MCP 状态，例如 CLI 的 `/mcp`。
3. 打开单独的测试聊天，用宿主显示的实际聊天 ID（CLI 可用 `/status` 查看）执行 `node "/实际路径/portable/bin/ca.mjs" on --session ID`。如果配置了 MCP，也可调用 `context_archive_toggle`，明确传入该聊天的 ID 和 `enabled: true`。
4. 在测试聊天发送一条合成文本，随后用同一 ID 运行 `status --session ID --json` 并用 `search --session ID --query "测试文本"` 核对记录。测试结束后调用 `off --session ID`，或通过 MCP 传 `enabled: false`。正式使用时，只为你选定的聊天开启。

`UserPromptSubmit` 记录当轮输入，同时提供已保存规则和待确认提醒。宿主若提供回复文本，`Stop` 记录对应回复。配对的 `PreCompact` 和 `PostCompact` 记录成功压缩，`SessionStart` 的 `compact` 事件按需注入归档摘要。

遇到偏移话题时单独确认该条消息是否写入，满足条件后另行确认是否切换主主题。[CLI 和 MCP 操作](../../README.md#主题偏移)

钩子与 MCP 使用同一个归档根。若使用 `CA_HOME` 或 `DSH_HOME`，请从启动 Codex 的环境统一配置。旧版 `notify` 脚本只提示迁移，自动归档由生命周期钩子处理。

[Codex 钩子配置与信任](https://learn.chatgpt.com/docs/hooks#review-and-trust-hooks) · [Codex CLI 命令](https://learn.chatgpt.com/docs/developer-commands?surface=cli)
