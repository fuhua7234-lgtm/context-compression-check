# Claude Code 适配

按 [安装说明](../../../INSTALL.md) 安装完整 Skill，再配置本地 Claude Code 的 MCP 和生命周期钩子。需要 Node.js 20 或以上，以及支持下列钩子事件的 Claude Code 版本。配置完成后，各会话的归档仍默认关闭。

1. 将 [`settings.example.json`](settings.example.json) 里的钩子合并到用户级 `~/.claude/settings.json`。用已安装目录中 `portable` 的绝对路径替换示例路径，保留引号与已有配置。每条钩子命令只注册一次。
2. 登记用户级本地 MCP。先用 `claude mcp get context_archive` 查看已有同名条目。存在时核对其启动命令和路径，保留其他 MCP 设置。首次登记时使用下面的命令并替换绝对路径。

   ```sh
   claude mcp add --transport stdio --scope user context_archive -- node "/absolute/path/portable/bin/mcp.mjs"
   claude mcp get context_archive
   ```

3. 重新打开 Claude Code，用 `/hooks` 核对这五个事件的命令和来源，用 `/mcp` 确认 `context_archive` 已连接。
4. 要验证自动归档，在你授权开启的独立测试会话中使用宿主提供的实际会话 ID。也可用 `claude --session-id "新生成的 UUID"` 启动已知 ID 的测试会话。通过 `context_archive_toggle` 开启该会话，发送一条合成文本，再用 `context_archive_status` 和 `context_archive_search` 核对消息。测试结束关闭该会话的归档。
5. 也可以在终端通过 `node "/实际路径/portable/bin/ca.mjs"` 使用 `on`、`status`、`search` 和 `off`，每次传入 `--session ID`。用 `status --session ID --json` 查看状态，用 `search --session ID --query "测试文本"` 查找消息。

`UserPromptSubmit` 记录当轮输入，同时提供已保存规则和待确认提醒。宿主若提供回复文本，`Stop` 记录对应回复。配对的 `PreCompact` 和 `PostCompact` 记录成功压缩，`SessionStart` 的 `compact` 事件按需注入归档摘要。

钩子、MCP 和 CLI 都使用同一个归档根。自定义 `CA_HOME` 或 `DSH_HOME` 时，请从启动 Claude Code 和运行独立 CLI 的环境统一配置。

遇到偏移话题时单独确认该条消息是否写入，满足条件后另行确认是否切换主主题。[CLI 和 MCP 操作](../../README.md#主题偏移)

适配器使用宿主提供的当前回合事件，开启后从下一条提示开始收集。它会在宿主提供稳定事件 ID 时去重。没有 ID 的提示按每次提交分别记录，以保留用户有意重复的内容。

[Claude Code 钩子](https://code.claude.com/docs/en/hooks) · [Claude Code MCP](https://code.claude.com/docs/en/mcp) · [Claude Code CLI 参数](https://code.claude.com/docs/en/cli-reference)
