# Claude Code 适配

自动归档适用于支持 `UserPromptSubmit`、`Stop`、`PreCompact`、`PostCompact` 和 `SessionStart` 的本地 Claude Code，需要 Node.js 20 或以上。只使用 Skill 时，按 [安装说明](../../../README.md#只使用-skill-检查对话) 放入完整的 Skill 目录即可。

1. 将 [`settings.example.json`](settings.example.json) 中的钩子合并到 `~/.claude/settings.json` 或项目的 `.claude/settings.json`。用安装目录中 `portable` 的绝对路径替换示例路径，保留引号与已有配置。打开 Claude Code，用 `/hooks` 核对这五个事件的命令与来源。
2. 打开单独的测试会话，用宿主提供的实际会话 ID 执行 `node "/实际路径/portable/bin/ca.mjs" on --session ID`。CLI 也支持用 `claude --session-id "新生成的 UUID"` 启动一个已知 ID 的测试会话。
3. 在测试会话发送一条合成文本，随后用同一 ID 运行 `status --session ID --json` 并用 `search --session ID --query "测试文本"` 核对记录。测试结束后调用 `off --session ID`。正式使用时，只为你选定的会话开启。

`UserPromptSubmit` 记录当轮输入，同时提供已保存规则和待确认提醒。宿主若提供回复文本，`Stop` 记录对应回复。配对的 `PreCompact` 和 `PostCompact` 记录成功压缩，`SessionStart` 的 `compact` 事件按需注入归档摘要。

## 在对话中使用 MCP

配置钩子后可用 CLI 查记录、确认新话题写入或切换主主题。希望由助手在对话中调用这些操作时，可以另行登记本地 MCP。以用户级配置为例，替换下方的绝对路径。

```sh
claude mcp add --transport stdio --scope user context_archive -- node "/absolute/path/portable/bin/mcp.mjs"
claude mcp get context_archive
```

重新打开 Claude Code 后，也可用 `/mcp` 检查状态。钩子、CLI 和 MCP 都要使用相同的归档根。自定义 `CA_HOME` 时，在启动 Claude Code 和运行独立 CLI 的环境里使用同一个值。

遇到偏移话题时单独确认该条消息是否写入，满足条件后另行确认是否切换主主题。[CLI 和 MCP 操作](../../README.md#主题偏移)

适配器使用宿主提供的当前回合事件，开启后从下一条提示开始收集。它会在宿主提供稳定事件 ID 时去重。没有 ID 的提示按每次提交分别记录，以保留用户有意重复的内容。

[Claude Code 钩子](https://code.claude.com/docs/en/hooks) · [Claude Code MCP](https://code.claude.com/docs/en/mcp) · [Claude Code CLI 参数](https://code.claude.com/docs/en/cli-reference)
