# Codex 适配

按 [安装说明](../../../INSTALL.md) 安装完整 Skill，再配置本地 Codex 的 MCP 和生命周期钩子。需要 Node.js 20 或以上，以及支持下列钩子事件的 Codex 版本。配置完成后，各聊天的归档仍默认关闭。

1. 把 [`config.example.toml`](config.example.toml) 的钩子和 `[mcp_servers.context_archive]` 合并到用户级 `~/.codex/config.toml`。如果设置了 `CODEX_HOME`，使用其中的 `config.toml`。用已安装目录中 `portable` 的绝对路径替换示例路径，保留引号和其他配置。检查同名 MCP 条目与相同钩子命令，每项只注册一次。
2. 重新打开 Codex，检查并信任新增的钩子。CLI 使用 `/hooks`。桌面版可用输入框的「Review hooks」或「Settings → Hooks」。Codex 会跳过尚未信任的钩子。用 CLI 的 `/mcp` 或客户端的 MCP 状态查看 `context_archive` 是否连接。
3. 要验证自动归档，在你授权开启的独立测试聊天中取得宿主提供的实际聊天 ID（CLI 可用 `/status` 查看）。通过 `context_archive_toggle` 开启该聊天，发送一条合成文本，再用 `context_archive_status` 和 `context_archive_search` 核对消息。测试结束关闭该聊天的归档。
4. 也可以在终端通过 `node "/实际路径/portable/bin/ca.mjs"` 使用 `on`、`status`、`search` 和 `off`，每次传入 `--session ID`。用 `status --session ID --json` 查看状态，用 `search --session ID --query "测试文本"` 查找消息。

`UserPromptSubmit` 记录当轮输入，同时提供已保存规则和待确认提醒。宿主若提供回复文本，`Stop` 记录对应回复。配对的 `PreCompact` 和 `PostCompact` 记录成功压缩，`SessionStart` 的 `compact` 事件按需注入归档摘要。

遇到偏移话题时单独确认该条消息是否写入，满足条件后另行确认是否切换主主题。[CLI 和 MCP 操作](../../README.md#主题偏移)

钩子、MCP 和 CLI 使用同一个归档根。若使用 `CA_HOME` 或 `DSH_HOME`，请从启动 Codex 和运行独立 CLI 的环境统一配置。旧版 `notify` 脚本只提示迁移，自动归档由生命周期钩子处理。

[Codex 钩子配置与信任](https://learn.chatgpt.com/docs/hooks#review-and-trust-hooks) · [Codex CLI 命令](https://learn.chatgpt.com/docs/developer-commands?surface=cli)
